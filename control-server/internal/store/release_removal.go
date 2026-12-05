package store

import (
	"context"
	"github.com/art-shier/deployctl/control-server/internal/domain"
	"github.com/jackc/pgx/v5"
	"slices"
)

// Persist the intermediate state before touching the registry. A failed cleanup
// stays visible and can be retried without serving a partly removed version.
func (s *Store) DeleteRelease(ctx context.Context, slug, version, actor string, remove func(domain.Project, []string, []string) error) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = scanProject(tx.QueryRow(ctx, "SELECT data FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL FOR UPDATE", slug)); err != nil {
		return err
	}
	release, err := scanRelease(tx.QueryRow(ctx, "SELECT data,status FROM ctl_releases WHERE project=$1 AND version=$2 FOR UPDATE", slug, version))
	if err != nil {
		return err
	}
	if release.DeploymentType == "static" {
		return domain.ErrInvalid
	}
	if release.Status == "deleted" {
		return nil
	}
	if _, err = tx.Exec(ctx, "UPDATE ctl_releases SET status='deleting' WHERE id=$1", release.ID); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, "UPDATE ctl_projects SET stable_version='' WHERE slug=$1 AND stable_version=$2", slug, version); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}

	cleanup, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer cleanup.Rollback(ctx)
	project, err := scanProject(cleanup.QueryRow(ctx, "SELECT data FROM ctl_projects WHERE slug=$1 AND deleted_at IS NULL FOR UPDATE", slug))
	if err != nil {
		return err
	}
	if err = lockRepositories(ctx, cleanup, release.ImageRepository()); err != nil {
		return err
	}
	var status string
	if err = cleanup.QueryRow(ctx, "SELECT status FROM ctl_releases WHERE id=$1", release.ID).Scan(&status); err != nil {
		return err
	}
	if status == "deleted" {
		return nil
	}
	// Include retired releases and other projects sharing this registry repository.
	rows, err := cleanup.Query(ctx, `SELECT DISTINCT ref FROM ctl_releases r CROSS JOIN LATERAL (
 SELECT data->>'image' AS ref UNION ALL SELECT value FROM jsonb_each_text(data->'images')
 ) images WHERE r.id<>$1 AND status NOT IN ('deleted','deleting') AND split_part(ref,'@',1)=$2`, release.ID, release.ImageRepository())
	if err != nil {
		return err
	}
	kept, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	var unused []string
	for _, image := range release.ImageReferences() {
		if !slices.Contains(kept, image) {
			unused = append(unused, image)
		}
	}
	if len(unused) > 0 && project.ImageRepository == release.ImageRepository() {
		if err = remove(project, unused, kept); err != nil {
			return err
		}
	}
	if _, err = cleanup.Exec(ctx, "UPDATE ctl_releases SET status='deleted' WHERE id=$1", release.ID); err != nil {
		return err
	}
	if err = audit(ctx, cleanup, actor, "release.delete:"+version, slug, "", nil); err != nil {
		return err
	}
	return cleanup.Commit(ctx)
}
