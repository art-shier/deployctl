package httpapi

import (
	"context"
	"errors"
	"net/http"
	"os"

	"github.com/art-shier/deployctl/control-server/internal/artifacts"
	"github.com/art-shier/deployctl/control-server/internal/auth"
	"github.com/art-shier/deployctl/control-server/internal/domain"
	"github.com/art-shier/deployctl/control-server/internal/registry"
)

func (s *Server) checkReleaseImage(ctx context.Context, image, repository, proof string) error {
	if s.options.Verifier == nil {
		return domain.ErrInvalid
	}
	if proof == "" {
		return s.options.Verifier.CheckManifest(ctx, image, repository)
	}
	verifier, ok := s.options.Verifier.(ProofManifestVerifier)
	if !ok {
		return domain.ErrInvalid
	}
	return verifier.CheckManifestWithToken(ctx, image, repository, proof)
}

// Only expose operational fields. Environment values and commands may contain private data.
func packageOverview(pack artifacts.ValidatedPackage) map[string]any {
	d := pack.Manifest["deployment"].(map[string]any)
	components := map[string]any{}
	var endpoint any
	files := []string{"release.yaml", "compose.yaml", ".env.example", "README.md"}
	if pack.Release.SchemaVersion == 3 {
		primary, _ := d["primary_endpoint"].(string)
		for _, kind := range []string{"services", "jobs"} {
			for name, value := range d[kind].(map[string]any) {
				node := value.(map[string]any)
				lifecycle := node["lifecycle"]
				if kind == "jobs" {
					lifecycle = "job"
				}
				components[name] = map[string]any{"kind": lifecycle, "image": node["image"], "depends_on": node["depends_on"]}
				endpoints, _ := node["endpoints"].(map[string]any)
				for alias, raw := range endpoints {
					if name+"."+alias == primary {
						e := raw.(map[string]any)
						endpoint = map[string]any{"name": primary, "service": name, "container_port": e["container_port"], "host_port": e["host_port"]}
					}
				}
			}
		}
	} else {
		c := d["container"].(map[string]any)
		components["app"] = map[string]any{"kind": "application", "image": pack.Release.Image}
		endpoint = map[string]any{"name": "app", "service": "app", "container_port": c["port"], "host_port": c["host_port"]}
		hooks, _ := pack.Manifest["hooks"].(map[string]any)
		for _, key := range []string{"pre_install", "post_install"} {
			if h, ok := hooks[key].(map[string]any); ok {
				if path, ok := h["path"].(string); ok {
					files = append(files, path)
				}
			}
		}
	}
	return map[string]any{"version": pack.Release.Version, "components": components, "endpoint": endpoint, "files": files}
}

func (s *Server) previewPackage(w http.ResponseWriter, r *http.Request, p auth.Principal) error {
	slug := r.PathValue("slug")
	if err := permitted(p, "release.publish", slug, ""); err != nil {
		return err
	}
	project, err := s.store.GetProject(r.Context(), slug)
	if err != nil {
		return err
	}
	if !p.CanInGroup("release.publish", slug, project.Group, "") {
		return errForbidden
	}
	if project.DeploymentType == "static" {
		return domain.ErrInvalid
	}
	proof := r.Header.Get("X-Registry-Verification-Token")
	if err := registry.ValidateVerificationToken(proof); err != nil {
		return err
	}
	pack, err := artifacts.Validate(http.MaxBytesReader(w, r.Body, artifacts.MaxPackage), "", slug)
	if err != nil {
		return err
	}
	if pack.Release.ImageRepository() != project.ImageRepository {
		return domain.ErrInvalid
	}
	checks := map[string]bool{}
	missing := []string{}
	for _, image := range pack.Release.ImageReferences() {
		if err := r.Context().Err(); err != nil {
			return err
		}
		err := s.checkReleaseImage(r.Context(), image, project.ImageRepository, proof)
		checks[image] = err == nil
		if errors.Is(err, registry.ErrManifestMissing) {
			missing = append(missing, image)
		}
	}
	result := packageOverview(pack)
	result["checks"] = checks
	result["missing"] = missing
	reply(w, 200, result)
	return nil
}

func (s *Server) packageDetails(w http.ResponseWriter, r *http.Request, p auth.Principal) error {
	slug := r.PathValue("slug")
	if err := permitted(p, "release.read", slug, ""); err != nil {
		return err
	}
	release, err := s.store.GetReleaseByVersion(r.Context(), slug, r.PathValue("version"))
	if err != nil {
		return err
	}
	return s.writePackageDetails(w, release, 0)
}

func (s *Server) deploymentPackage(w http.ResponseWriter, r *http.Request, p auth.Principal) error {
	slug, env := r.PathValue("slug"), r.URL.Query().Get("environment")
	if domain.ValidateName(env, 32) != nil {
		return domain.ErrInvalid
	}
	if err := permitted(p, "resolve", slug, env); err != nil {
		return err
	}
	resolved, err := s.store.Resolve(r.Context(), slug, env, r.URL.Query().Get("version"))
	if err != nil {
		return err
	}
	if !p.CanInGroup("resolve", slug, resolved.Project.Group, env) {
		return errForbidden
	}
	return s.writePackageDetails(w, resolved.Release, resolved.Revision.Configuration.DeploymentDefaults.HostPort)
}
func (s *Server) writePackageDetails(w http.ResponseWriter, release domain.Release, hostPort int) error {
	if release.DeploymentType == "static" {
		return domain.ErrInvalid
	}
	path, err := artifacts.ArtifactPath(s.options.ArtifactsDir, release)
	if err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return domain.ErrNotFound
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	pack, err := artifacts.Validate(f, release.SHA256, release.Project)
	if err != nil {
		return err
	}
	result := packageOverview(pack)
	if endpoint, ok := result["endpoint"].(map[string]any); ok && hostPort > 0 {
		endpoint["host_port"] = hostPort
	}
	reply(w, 200, result)
	return nil
}
