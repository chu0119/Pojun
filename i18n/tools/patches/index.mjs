// The fixed edits a synced tree needs so the fork's own releases, image and self-update are used instead of upstream's
// (Task 13). Applied by `apply-patches` (src/patches.mjs); paths are relative to the repository root.
//
// `with` may use {{REPO}} (owner/name as given) and {{OWNER_LC}} (the owner, lowercased: GHCR needs a lowercase image
// path). An `anchor` must be found exactly `count` times (default 1); `replaceAll` needs at least one occurrence.
//
// Notes on single entries:
// - .env.example names the image twice (a comment and the commented-out override), hence count 2.
// - build.sh has three `go build` lines. The -X goes INSIDE the quoted -ldflags value (after the closing quote it would
//   be a flag `go build` does not know). `${POJUN_UPDATE_REPO:-...}` lets a release workflow override the default.
// - hosttools.go downloads the killwxapkg binary at run time from the release of `{{REPO}}`: the fork's release must
//   publish that asset (localized-release.yml keeps upstream's KillWxapkg build step).
// - README.md: chu0119/pojun-skill (a separate upstream project) is deliberately not touched.

/** @type {{file: string, anchor?: string, count?: number, replaceAll?: string, with: string}[]} */
export const PATCHES = [
  { file: "install.sh", anchor: 'REPO="chu0119/Pojun"', with: 'REPO="{{REPO}}"' },
  {
    file: "install.sh",
    anchor: "chu0119/Pojun|killwxapkg_linux_{arch}|killwxapkg",
    with: "{{REPO}}|killwxapkg_linux_{arch}|killwxapkg",
  },
  { file: "docker-compose.yml", anchor: "ghcr.io/chu0119/pojun", with: "ghcr.io/{{OWNER_LC}}/pojun-english" },
  { file: ".env.example", anchor: "ghcr.io/chu0119/pojun", count: 2, with: "ghcr.io/{{OWNER_LC}}/pojun-english" },
  {
    file: "build.sh",
    anchor: '-ldflags "-s -w -buildid= -X main.version=${POJUN_BUILD_VERSION}"',
    count: 3,
    with: '-ldflags "-s -w -buildid= -X main.version=${POJUN_BUILD_VERSION} -X github.com/chu0119/pojun/selfupdate.Repo=${POJUN_UPDATE_REPO:-{{REPO}}}"',
  },
  { file: "README.md", replaceAll: "ghcr.io/chu0119/pojun", with: "ghcr.io/{{OWNER_LC}}/pojun-english" },
  { file: "README.md", replaceAll: "chu0119/Pojun", with: "{{REPO}}" },
  { file: "hosttools/hosttools.go", anchor: "chu0119/Pojun", count: 2, with: "{{REPO}}" },
];

/** The files that must be free of upstream references once the patches are applied (see verifyNoUpstreamRefs). */
export const VERIFY_FILES = ["install.sh", "build.sh", "docker-compose.yml", ".env.example", "README.md", "hosttools/hosttools.go"];
