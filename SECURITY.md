# DevFix.AI operating boundaries

Run this build locally with trusted users. Public registration is enabled. The JSON store and imported sources are unencrypted on disk. Restrict access to the project and data folders. Never commit .env, data/workspaces, database snapshots or generated model files. Back up private source separately. Do not rely on a filename filter to catch every credential embedded in code.

Static mode does not run submitted Python. Legacy MCP host execution is disabled. Test doubles are limited to test mode. Do not set NODE_ENV=test on a deployed service. Do not use a shared production database for tests.

The opt-in Linux runner creates separate user, network, PID, IPC and UTS namespaces, clears its environment, drops capabilities and uses a read-only filesystem with /usr and an optional read-only test copy. CPU, address space, processes, open files, wall time and output are bounded. There is no shell expansion of model output. The worker shares the kernel and can read system files in /usr. Use a dedicated disposable Linux machine with no sensitive system content for untrusted workloads. The runner does not provide VM-level containment or protection against kernel vulnerabilities.

Archive handling rejects traversal, symbolic links, normalized duplicates and several classes of sensitive or excessive entries. Enforce external storage quotas and ingress limits for any networked environment. Review candidate archives locally before distributing them. Generated code and project test output are untrusted. Browser previews of submitted web code are for controlled examples only.

The GitHub token is optional and server-side. Use a single-repository fine-grained token with only necessary contents and pull request access. Do not grant workflow administration. Review repository workflows before authorizing a PR, as a new branch may trigger CI. Revoke credentials if exposed.

No live model, external publication, hosted deployment or independent penetration test is claimed by this package.
