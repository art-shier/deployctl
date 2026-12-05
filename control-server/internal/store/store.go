package store

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"slices"
	"time"

	"github.com/art-shier/deployctl/control-server/internal/auth"
	"github.com/art-shier/deployctl/control-server/internal/domain"
	"github.com/art-shier/deployctl/control-server/internal/secrets"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schema string

type Store struct {
	pool   *pgxpool.Pool
	cipher *secrets.Cipher
}
type Resolved struct {
	Project  domain.Project
	Release  domain.Release
	Revision domain.Revision
}

func New(pool *pgxpool.Pool, cipher *secrets.Cipher) *Store { return &Store{pool, cipher} }
func (s *Store) Ping(ctx context.Context) error             { return s.pool.Ping(ctx) }
func (s *Store) Migrate(ctx context.Context) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtext(current_database() || ':ctl-schema'))"); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, schema); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
func mapped(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.ErrNotFound
	}
	var p *pgconn.PgError
	if errors.As(err, &p) && p.Code == "23505" {
		return domain.ErrConflict
	}
	if errors.As(err, &p) && p.Code == "23503" {
		return domain.ErrInvalid
	}
	return err
}
func validProject(p domain.Project) error {
	if p.Group != "" && domain.ValidateName(p.Group, 48) != nil {
		return domain.ErrInvalid
	}
	if domain.ValidateName(p.Slug, 48) != nil || domain.ValidateName(p.DefaultEnvironment, 32) != nil || p.Name == "" || len(p.Name) > 512 || len(p.Description) > 8192 || len(p.Repository) > 1024 {
		return domain.ErrInvalid
	}
	repo := regexp.MustCompile(`^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?/[a-z0-9]+([._-][a-z0-9]+)*(/[a-z0-9]+([._-][a-z0-9]+)*)*$`)
	kind, err := domain.DeploymentType(p.DeploymentType)
	if err != nil {
		return err
	}
	if kind == "static" {
		if p.ImageRepository != "" {
			return domain.ErrInvalid
		}
		return nil
	}
	if !repo.MatchString(p.ImageRepository) {
		return domain.ErrInvalid
	}
	return nil
}
func audit(ctx context.Context, tx pgx.Tx, actor, action, project, environment string, keys []string) error {
	a := domain.AuditEvent{ID: domain.NewID(), Actor: actor, Action: action, Project: project, Environment: environment, Keys: keys, CreatedAt: time.Now().UTC()}
	b, _ := json.Marshal(a)
	_, err := tx.Exec(ctx, "INSERT INTO ctl_audit(id,project,data,created_at) VALUES($1,$2,$3,$4)", a.ID, project, b, a.CreatedAt)
	return err
}
func (s *Store) CreateProject(ctx context.Context, p domain.Project, actor string) (domain.Project, error) {
	return s.CreateProjectAuthorized(ctx, p, auth.Principal{ID: actor, Role: "owner"})
}
func (s *Store) CreateProjectAuthorized(ctx context.Context, p domain.Project, principal auth.Principal) (domain.Project, error) {
	actor := principal.ID
	var kindErr error
	p.DeploymentType, kindErr = domain.DeploymentType(p.DeploymentType)
	if kindErr != nil {
		return p, kindErr
	}
	if p.Group == "" {
		p.Group = "default"
	}
	if p.DefaultEnvironment == "" {
		p.DefaultEnvironment = "prod"
	}
	if err := validProject(p); err != nil {
		return p, err
	}
	p.CreatedAt = time.Now().UTC()
	b, _ := json.Marshal(p)
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return p, err
	}
	defer tx.Rollback(ctx)
	if !principal.CanCreateProject(p.Slug, p.Group, p.DefaultEnvironment) {
		return p, domain.ErrForbidden
	}
	if err = s.lockGroup(ctx, tx, p.Group); err != nil {
		return p, err
	}
	if err = lockRepositories(ctx, tx, p.ImageRepository); err != nil {
		return p, err
	}
	if principal.Role != "owner" && p.DeploymentType == "docker" {
		rows, err := tx.Query(ctx, "SELECT slug,group_slug,deleted_at IS NOT NULL FROM ctl_projects WHERE data->>'image_repository'=$1", p.ImageRepository)
		if err != nil {
			return p, err
		}
		defer rows.Close()
		for rows.Next() {
			var slug, group string
			var archived bool
			if err = rows.Scan(&slug, &group, &archived); err != nil {
				return p, err
			}
			if archived || !principal.CanInGroup("registry.push", slug, group, "") {
				return p, domain.ErrForbidden
			}
		}
		if err = rows.Err(); err != nil {
			return p, err
		}
		rows.Close()
	}
	if _, err = tx.Exec(ctx, "INSERT INTO ctl_projects(slug,group_slug,data) VALUES($1,$2,$3)", p.Slug, p.Group, b); err != nil {
		return p, mapped(err)
	}
	if _, err = s.saveRevision(ctx, tx, p.Slug, p.DefaultEnvironment, 0, domain.Configuration{}, "stable"); err != nil {
		return p, err
	}
	if err = audit(ctx, tx, actor, "project.create", p.Slug, "", nil); err != nil {
		return p, err
	}
	return p, tx.Commit(ctx)
}

type scanner interface{ Scan(...any) error }

func scanProject(row scanner) (domain.Project, error) {
	var p domain.Project
	var b []byte
	err := row.Scan(&b)
	if err != nil {
		return p, mapped(err)
	}
	err = json.Unmarshal(b, &p)
	if err == nil {
		p.DeploymentType, err = domain.DeploymentType(p.DeploymentType)
	}
	return p, err
}
func (s *Store) GetProject(ctx context.Context, slug string) (domain.Project, error) {
	return scanProject(s.pool.QueryRow(ctx, "SELECT data FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL", slug))
}
func (s *Store) ListProjects(ctx context.Context) ([]domain.Project, error) {
	rows, err := s.pool.Query(ctx, "SELECT data FROM ctl_projects WHERE deleted_at IS NULL ORDER BY slug")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.Project{}
	for rows.Next() {
		p, err := scanProject(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}
func (s *Store) UpdateProject(ctx context.Context, p domain.Project, actor string) (domain.Project, error) {
	return s.UpdateProjectAuthorized(ctx, p, auth.Principal{ID: actor, Role: "owner"})
}
func (s *Store) UpdateProjectAuthorized(ctx context.Context, p domain.Project, principal auth.Principal) (domain.Project, error) {
	actor := principal.ID
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return p, err
	}
	defer tx.Rollback(ctx)
	old, err := scanProject(tx.QueryRow(ctx, "SELECT data FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL FOR UPDATE", p.Slug))
	if err != nil {
		return p, err
	}
	if !principal.CanInGroup("project.update", old.Slug, old.Group, "") {
		return p, domain.ErrForbidden
	}
	if p.DeploymentType == "" {
		p.DeploymentType = old.DeploymentType
	}
	if p.DeploymentType != old.DeploymentType {
		return p, domain.ErrConflict
	}
	if err := validProject(p); err != nil {
		return p, err
	}
	if principal.Role != "owner" && p.ImageRepository != old.ImageRepository {
		return p, domain.ErrForbidden
	}
	if principal.Role != "owner" && ((p.Group != "" && p.Group != old.Group) || (p.DefaultEnvironment != old.DefaultEnvironment && !principal.CanInGroup("configuration.write", old.Slug, old.Group, p.DefaultEnvironment))) {
		return p, domain.ErrForbidden
	}
	p.CreatedAt = old.CreatedAt
	if p.Group == "" {
		p.Group = old.Group
	}
	if err = s.lockGroup(ctx, tx, p.Group); err != nil {
		return p, err
	}
	if err = lockRepositories(ctx, tx, old.ImageRepository, p.ImageRepository); err != nil {
		return p, err
	}
	// Existing environment identities and immutable releases remain intact.
	var exists bool
	if err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM ctl_environments WHERE project=$1 AND name=$2)", p.Slug, p.DefaultEnvironment).Scan(&exists); err != nil {
		return p, err
	}
	if !exists {
		if _, err = s.saveRevision(ctx, tx, p.Slug, p.DefaultEnvironment, 0, domain.Configuration{}, "stable"); err != nil {
			return p, err
		}
	}
	b, _ := json.Marshal(p)
	if _, err = tx.Exec(ctx, "UPDATE ctl_projects SET data=$2,group_slug=$3 WHERE slug=$1", p.Slug, b, p.Group); err != nil {
		return p, mapped(err)
	}
	if err = audit(ctx, tx, actor, "project.update", p.Slug, "", nil); err != nil {
		return p, err
	}
	return p, tx.Commit(ctx)
}
func (s *Store) readRevision(row scanner) (domain.Revision, error) {
	var r domain.Revision
	var encrypted []byte
	err := row.Scan(&r.ID, &r.Project, &r.Environment, &r.Revision, &r.TargetVersion, &encrypted, &r.CreatedAt)
	if err != nil {
		return r, mapped(err)
	}
	b, err := s.cipher.Open(encrypted, r.Project+"/"+r.Environment+"/"+r.ID)
	if err != nil {
		return r, err
	}
	err = json.Unmarshal(b, &r.Configuration)
	return r, err
}

const revisionSelect = `SELECT r.id,r.project,r.environment,r.revision,r.target_version,r.ciphertext,r.created_at FROM ctl_environments e JOIN ctl_revisions r ON r.id=e.current_id WHERE e.project=$1 AND e.name=$2`

func (s *Store) GetRevision(ctx context.Context, project, env string) (domain.Revision, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return domain.Revision{}, err
	}
	defer tx.Rollback(ctx)
	p, err := scanProject(tx.QueryRow(ctx, "SELECT data FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL", project))
	if err != nil {
		return domain.Revision{}, err
	}
	r, err := s.projectRevision(ctx, tx, p, env)
	if err != nil {
		return r, err
	}
	return r, tx.Commit(ctx)
}
func (s *Store) ListEnvironments(ctx context.Context, project string) ([]string, error) {
	if _, err := s.GetProject(ctx, project); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, environmentNames, project)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var name string
		if err = rows.Scan(&name); err != nil {
			return nil, err
		}
		out = append(out, name)
	}
	return out, rows.Err()
}
func (s *Store) saveRevision(ctx context.Context, tx pgx.Tx, project, env string, expected int64, cfg domain.Configuration, target string) (domain.Revision, error) {
	r := domain.Revision{ID: domain.NewID(), Project: project, Environment: env, Configuration: cfg, TargetVersion: target, CreatedAt: time.Now().UTC()}
	if domain.ValidateName(env, 32) != nil || expected < 0 || domain.ValidateConfiguration(cfg) != nil {
		return r, domain.ErrInvalid
	}
	if target == "" {
		target = "stable"
		r.TargetVersion = target
	}
	if target != "stable" && domain.ValidateVersion(target) != nil {
		return r, domain.ErrInvalid
	}
	if target != "stable" {
		var ok bool
		err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM ctl_releases WHERE project=$1 AND version=$2 AND status='published')", project, target).Scan(&ok)
		if err != nil {
			return r, err
		}
		if !ok {
			return r, domain.ErrInvalid
		}
	}
	if _, err := tx.Exec(ctx, "INSERT INTO ctl_environments(project,name) VALUES($1,$2) ON CONFLICT DO NOTHING", project, env); err != nil {
		return r, mapped(err)
	}
	var current int64
	if err := tx.QueryRow(ctx, "SELECT revision FROM ctl_environments WHERE project=$1 AND name=$2 FOR UPDATE", project, env).Scan(&current); err != nil {
		return r, err
	}
	if current != expected {
		return r, domain.ErrConflict
	}
	r.Revision = current + 1
	b, err := json.Marshal(cfg)
	if err != nil {
		return r, err
	}
	encrypted, err := s.cipher.Seal(b, project+"/"+env+"/"+r.ID)
	if err != nil {
		return r, err
	}
	if _, err = tx.Exec(ctx, "INSERT INTO ctl_revisions(id,project,environment,revision,target_version,ciphertext,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)", r.ID, project, env, r.Revision, target, encrypted, r.CreatedAt); err != nil {
		return r, mapped(err)
	}
	_, err = tx.Exec(ctx, "UPDATE ctl_environments SET current_id=$3,revision=$4 WHERE project=$1 AND name=$2", project, env, r.ID, r.Revision)
	return r, err
}
func (s *Store) SaveRevision(ctx context.Context, project, env string, expected int64, cfg domain.Configuration, target, actor string) (domain.Revision, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.Revision{}, err
	}
	defer tx.Rollback(ctx)
	if _, err = scanProject(tx.QueryRow(ctx, "SELECT data FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL FOR UPDATE", project)); err != nil {
		return domain.Revision{}, err
	}
	r, err := s.saveRevision(ctx, tx, project, env, expected, cfg, target)
	if err != nil {
		return r, err
	}
	keys := []string{}
	for k := range cfg.RuntimeEnv {
		keys = append(keys, "runtime:"+k)
	}
	for k := range cfg.InstallParams {
		keys = append(keys, "install:"+k)
	}
	slices.Sort(keys)
	if err = audit(ctx, tx, actor, "configuration.save", project, env, keys); err != nil {
		return r, err
	}
	return r, tx.Commit(ctx)
}
func scanRelease(row scanner) (domain.Release, error) {
	var r domain.Release
	var b []byte
	var status string
	if err := row.Scan(&b, &status); err != nil {
		return r, mapped(err)
	}
	if err := json.Unmarshal(b, &r); err != nil {
		return r, err
	}
	r.Status = status
	var err error
	r.DeploymentType, err = domain.DeploymentType(r.DeploymentType)
	if err != nil {
		return r, err
	}
	if r.ArchiveFormat == "" {
		r.ArchiveFormat = "tar.gz"
	}
	return r, nil
}

func (s *Store) GetReleaseByVersion(ctx context.Context, project, version string) (domain.Release, error) {
	return scanRelease(s.pool.QueryRow(ctx, "SELECT data,status FROM ctl_releases WHERE project=$1 AND version=$2 AND status<>'deleted' AND EXISTS(SELECT 1 FROM ctl_projects p WHERE p.slug=$1 AND p.deleted_at IS NULL)", project, version))
}
func (s *Store) PublishRelease(ctx context.Context, r domain.Release, stable bool, actor string) (domain.Release, error) {
	return s.PublishReleaseChecked(ctx, r, stable, actor, nil)
}

// Verification is performed while holding the same repository lock used by
// image removal. Another project sharing the repository cannot delete in between.
func (s *Store) PublishReleaseChecked(ctx context.Context, r domain.Release, stable bool, actor string, check func(domain.Project) error) (domain.Release, error) {
	return s.PublishReleaseAuthorized(ctx, r, stable, actor, nil, check)
}

// Authorization is separate from artifact persistence: deny stale rights before
// inspecting an immutable version, and persist only after conflict validation.
func (s *Store) PublishReleaseAuthorized(ctx context.Context, r domain.Release, stable bool, actor string, authorize, check func(domain.Project) error) (domain.Release, error) {
	checksum := regexp.MustCompile(`^[a-f0-9]{64}$`)
	kind, kindErr := domain.DeploymentType(r.DeploymentType)
	if kindErr != nil {
		return r, kindErr
	}
	r.DeploymentType = kind
	if r.ArchiveFormat == "" {
		r.ArchiveFormat = "tar.gz"
	}
	if domain.ValidateName(r.Project, 48) != nil || domain.ValidateVersion(r.Version) != nil || !checksum.MatchString(r.SHA256) || r.Size <= 0 || r.Commit != "" && !regexp.MustCompile(`^[a-f0-9]{40,64}$`).MatchString(r.Commit) {
		return r, domain.ErrInvalid
	}
	if kind == "docker" {
		if r.ValidateDockerImages() != nil || r.Size > 10*1024*1024 || r.ArchiveFormat != "tar.gz" {
			return r, domain.ErrInvalid
		}
	} else if r.Image != "" || r.SchemaVersion != 0 || len(r.Images) != 0 || len(r.Capabilities) != 0 || r.MinimumDeployctlVersion != "" || r.Size > 256*1024*1024 || r.ExpandedSize < 0 || r.ExpandedSize > 1024*1024*1024 || r.EntryCount < 1 || r.EntryCount > 50000 || r.ArchiveFormat != "zip" && r.ArchiveFormat != "tar.gz" {
		return r, domain.ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return r, err
	}
	defer tx.Rollback(ctx)
	p, err := scanProject(tx.QueryRow(ctx, "SELECT data FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL FOR NO KEY UPDATE", r.Project))
	if err != nil {
		return r, err
	}
	if p.DeploymentType != kind {
		return r, domain.ErrInvalid
	}
	if kind == "docker" && r.ImageRepository() != p.ImageRepository {
		return r, domain.ErrInvalid
	}
	if err = lockRepositories(ctx, tx, p.ImageRepository); err != nil {
		return r, err
	}
	if authorize != nil {
		if err = authorize(p); err != nil {
			return r, err
		}
	}
	old, err := scanRelease(tx.QueryRow(ctx, "SELECT data,status FROM ctl_releases WHERE project=$1 AND version=$2", r.Project, r.Version))
	isNew := errors.Is(err, domain.ErrNotFound)
	if err == nil {
		if old.SHA256 != r.SHA256 || old.Image != r.Image || old.SchemaVersion != r.SchemaVersion || !maps.Equal(old.Images, r.Images) || !slices.Equal(old.Capabilities, r.Capabilities) || old.MinimumDeployctlVersion != r.MinimumDeployctlVersion || old.Status != "published" || old.DeploymentType != r.DeploymentType || old.ArchiveFormat != r.ArchiveFormat || old.Commit != r.Commit || old.Size != r.Size || kind == "static" && (old.ExpandedSize != r.ExpandedSize || old.EntryCount != r.EntryCount) {
			return r, domain.ErrConflict
		}
		r = old
	} else if !errors.Is(err, domain.ErrNotFound) {
		return r, err
	} else {
		r.ID = domain.NewID()
		r.CreatedAt = time.Now().UTC()
		r.Status = "published"
	}
	// Even an idempotent retry rechecks current permissions/registry/artifact integrity.
	if check != nil {
		if err = check(p); err != nil {
			return r, err
		}
	}
	if isNew {
		b, _ := json.Marshal(r)
		if _, err = tx.Exec(ctx, "INSERT INTO ctl_releases(id,project,version,status,data) VALUES($1,$2,$3,'published',$4)", r.ID, r.Project, r.Version, b); err != nil {
			return r, mapped(err)
		}
	}
	if stable {
		if _, err = tx.Exec(ctx, "UPDATE ctl_projects SET stable_version=$2 WHERE slug=$1", r.Project, r.Version); err != nil {
			return r, err
		}
	}
	if err = audit(ctx, tx, actor, "release.publish:"+r.Version, r.Project, "", nil); err != nil {
		return r, err
	}
	return r, tx.Commit(ctx)
}
func (s *Store) ListReleases(ctx context.Context, project string) ([]domain.Release, error) {
	if _, err := s.GetProject(ctx, project); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, "SELECT data,status FROM ctl_releases WHERE project=$1 AND status<>'deleted' ORDER BY data->>'created_at' DESC", project)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.Release{}
	for rows.Next() {
		r, e := scanRelease(rows)
		if e != nil {
			return nil, e
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
func (s *Store) GetRelease(ctx context.Context, project, id string) (domain.Release, error) {
	return scanRelease(s.pool.QueryRow(ctx, "SELECT data,status FROM ctl_releases WHERE project=$1 AND id=$2 AND EXISTS(SELECT 1 FROM ctl_projects p WHERE p.slug=$1 AND p.deleted_at IS NULL)", project, id))
}
func (s *Store) RetireRelease(ctx context.Context, project, version, actor string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = scanProject(tx.QueryRow(ctx, "SELECT data FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL FOR UPDATE", project)); err != nil {
		return err
	}
	cmd, err := tx.Exec(ctx, "UPDATE ctl_releases SET status='retired' WHERE project=$1 AND version=$2 AND status IN ('published','retired')", project, version)
	if err != nil {
		return err
	}
	if cmd.RowsAffected() != 1 {
		return domain.ErrNotFound
	}
	if err = audit(ctx, tx, actor, "release.retire:"+version, project, "", nil); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
func (s *Store) Resolve(ctx context.Context, project, env, version string) (Resolved, error) {
	out := Resolved{}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	out.Project, err = scanProject(tx.QueryRow(ctx, "SELECT data FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL", project))
	if err != nil {
		return out, err
	}
	if env == "" {
		env = out.Project.DefaultEnvironment
	}
	out.Revision, err = s.projectRevision(ctx, tx, out.Project, env)
	if err != nil {
		return out, err
	}
	out.Revision = effectiveRevision(out.Project, out.Revision)
	if err = domain.ValidateConfiguration(out.Revision.Configuration); err != nil {
		return out, err
	}
	if version == "" {
		version = out.Revision.TargetVersion
	}
	if version == "stable" {
		if err = tx.QueryRow(ctx, "SELECT stable_version FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL", project).Scan(&version); err != nil {
			return out, err
		}
	}
	out.Release, err = scanRelease(tx.QueryRow(ctx, "SELECT data,status FROM ctl_releases WHERE project=$1 AND version=$2 AND status='published'", project, version))
	if err != nil {
		return out, err
	}
	return out, tx.Commit(ctx)
}
