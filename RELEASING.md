# Releasing

Pushing a `v*` tag publishes the Docker image to Docker Hub and GHCR. A
pre-release tag (`v0.2.0-rc.1`) publishes only its exact version; a final tag
(`v0.2.0`) also moves `latest`, which Unraid installs follow by default. Treat
a final tag as a push to every install.

1. **CI is green on master** for the commit to be released.
2. **Versions and changelog are updated** in one pull request:
   - set `"version"` in the root and the three workspace `package.json` files,
     then run `npm install --package-lock-only` (the lockfile diff should
     contain only those version fields);
   - in `CHANGELOG.md`, check the entries, PR numbers and upgrade steps. Leave
     the section marked `Unreleased` until step 6.
3. **Tag a release candidate first**, `vX.Y.Z-rc.N`, and publish it as a
   GitHub pre-release. Run it for a few days on a real server with real drives,
   upgrading from the previous release.
4. **Check the upgrade steps** in the changelog against that upgrade: the
   compose stacks, the Unraid template, and a container created straight from
   the image.
5. **Check the Unraid template** in
   [tabilzad/unraid-plugins](https://github.com/tabilzad/unraid-plugins) still
   matches the app: environment variables and their defaults, the `/data`
   path, the port and the device access.
6. **Date the changelog** in a commit that changes only `CHANGELOG.md`:
   replace `Unreleased` with the release date and point the version's link at
   `compare/vPREVIOUS...vX.Y.Z`. Changelog fixes found in steps 3 to 5 can go
   in the same commit. Such a commit needs no new candidate; any other change
   does, from step 3.
7. **Tag the final release**, `vX.Y.Z`, on that commit.
8. **Check both images report the version.** For each platform:

   ```sh
   docker run -d --name sectorama-release-check --platform linux/arm64 \
     -e DISK_DISCOVERY_MOCK=true tabilzad/sectorama:X.Y.Z
   docker exec sectorama-release-check wget -qO- http://127.0.0.1:8888/api/v1/health
   docker rm -f -v sectorama-release-check
   ```

   Once the container is up, the response should contain
   `"version":"X.Y.Z"`. Repeat with `--platform linux/amd64`. Running arm64 on
   an amd64 host needs QEMU emulation.
9. **Publish the GitHub release** with notes taken from the changelog section,
   upgrade steps first.
