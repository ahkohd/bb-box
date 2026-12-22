export const DAEMON_INTERPRETERS = ["node", "node.exe", "nodejs"] as const;

export const NODE_NON_SCRIPT_OPTIONS = [
  "-e",
  "--eval",
  "-p",
  "--print",
  "-c",
  "--check",
  "-i",
  "--interactive",
  "-h",
  "--help",
  "-v",
  "--version",
  "--run",
  "--v8-options",
  "--completion-bash",
  "--prof-process",
] as const;

export const NODE_VALUE_OPTIONS = [
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--allow-fs-read",
  "--allow-fs-write",
  "--build-snapshot-config",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--cpu-prof-name",
  "--diagnostic-dir",
  "--disable-proto",
  "--disable-warning",
  "--dns-result-order",
  "--experimental-config-file",
  "--experimental-package-map",
  "--experimental-sea-config",
  "--experimental-test-isolation",
  "--experimental-test-tag-filter",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--heap-prof-name",
  "--heapsnapshot-near-heap-limit",
  "--heapsnapshot-signal",
  "--icu-data-dir",
  "--input-type",
  "--inspect-port",
  "--debug-port",
  "--inspect-publish-uid",
  "--localstorage-file",
  "--max-http-header-size",
  "--max-old-space-size",
  "--max-semi-space-size",
  "--max-old-space-size-percentage",
  "--network-family-autoselection-attempt-timeout",
  "--openssl-config",
  "--redirect-warnings",
  "--report-directory",
  "--report-dir",
  "--report-filename",
  "--report-signal",
  "--secure-heap",
  "--secure-heap-min",
  "--snapshot-blob",
  "--test-concurrency",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-global-setup",
  "--test-isolation",
  "--test-name-pattern",
  "--test-random-seed",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-rerun-failures",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
  "--title",
  "--tls-cipher-list",
  "--tls-keylog",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--trace-require-module",
  "--unhandled-rejections",
  "--use-largepages",
  "--v8-pool-size",
  "--watch-kill-signal",
  "--watch-path",
] as const;

export const NODE_BOOLEAN_OPTIONS = [
  "--abort-on-uncaught-exception",
  "--allow-addons",
  "--allow-child-process",
  "--allow-inspector",
  "--allow-openssl-store",
  "--allow-wasi",
  "--allow-worker",
  "--build-snapshot",
  "--cpu-prof",
  "--disable-sigusr1",
  "--disable-wasm-trap-handler",
  "--disallow-code-generation-from-strings",
  "--enable-etw-stack-walking",
  "--enable-fips",
  "--enable-network-family-autoselection",
  "--enable-source-maps",
  "--entry-url",
  "--experimental-addon-modules",
  "--experimental-default-config-file",
  "--experimental-eventsource",
  "--experimental-import-meta-resolve",
  "--experimental-import-text",
  "--experimental-inspector-network-resource",
  "--experimental-network-inspection",
  "--experimental-print-required-tla",
  "--experimental-storage-inspection",
  "--experimental-stream-iter",
  "--experimental-strip-types",
  "--experimental-test-coverage",
  "--experimental-test-module-mocks",
  "--experimental-transform-types",
  "--experimental-vm-modules",
  "--experimental-webstorage",
  "--experimental-worker-inspection",
  "--expose-gc",
  "--force-context-aware",
  "--force-fips",
  "--force-node-api-uncaught-exceptions-policy",
  "--frozen-intrinsics",
  "--heap-prof",
  "--insecure-http-parser",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--interpreted-frames-native-stack",
  "--jitless",
  "--node-memory-debug",
  "--openssl-legacy-provider",
  "--openssl-shared-config",
  "--pending-deprecation",
  "--permission",
  "--permission-audit",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--prof",
  "--report-compact",
  "--report-exclude-env",
  "--report-exclude-network",
  "--report-on-fatalerror",
  "--report-on-signal",
  "--report-uncaught-exception",
  "--test",
  "--test-force-exit",
  "--test-only",
  "--test-randomize",
  "--test-update-snapshots",
  "--throw-deprecation",
  "--tls-max-v1.2",
  "--tls-max-v1.3",
  "--tls-min-v1.0",
  "--tls-min-v1.1",
  "--tls-min-v1.2",
  "--tls-min-v1.3",
  "--trace-deprecation",
  "--trace-env",
  "--trace-env-js-stack",
  "--trace-env-native-stack",
  "--trace-exit",
  "--trace-promises",
  "--trace-sigint",
  "--trace-sync-io",
  "--trace-tls",
  "--trace-uncaught",
  "--trace-warnings",
  "--track-heap-objects",
  "--use-bundled-ca",
  "--use-env-proxy",
  "--use-openssl-ca",
  "--use-system-ca",
  "--watch",
  "--watch-preserve-output",
  "--zero-fill-buffers",
] as const;

export function csharpStringSet(items: readonly string[], comparer: "Ordinal" | "OrdinalIgnoreCase"): string {
  const literals = items.map((item) => `"${item}"`).join(", ");
  return `new HashSet<string>(new string[] { ${literals} }, StringComparer.${comparer})`;
}

export const AWK_DAEMON_MATCHER = `function bb_init_daemon_matcher(a, k) {
  split("${DAEMON_INTERPRETERS.join(" ")}", a, " "); for (k in a) bb_interp[a[k]] = 1
  split("${NODE_NON_SCRIPT_OPTIONS.join(" ")}", a, " "); for (k in a) bb_non_script[a[k]] = 1
  split("${NODE_VALUE_OPTIONS.join(" ")}", a, " "); for (k in a) bb_val_opt[a[k]] = 1
  split("${NODE_BOOLEAN_OPTIONS.join(" ")}", a, " "); for (k in a) bb_bool_opt[a[k]] = 1
}
function bb_is_daemon(start, parent,   i, prog, arg, eq, opt, nextw) {
  if (NF < start) return 0
  if (index($start, parent)) return 1
  prog = $start; sub(/^.*\\//, "", prog); prog = tolower(prog)
  if (!(prog in bb_interp)) return 0
  for (i = start + 1; i <= NF; i++) {
    arg = $i
    if (arg == "--") return (i + 1 <= NF && index($(i + 1), parent) > 0)
    if (arg == "-") return 0
    if (substr(arg, 1, 1) != "-") return index(arg, parent) > 0
    eq = index(arg, "=")
    opt = eq ? substr(arg, 1, eq - 1) : arg
    if (substr(opt, 1, 2) == "--") gsub(/_/, "-", opt)
    if (opt in bb_non_script) return 0
    if (opt ~ /^-[A-Za-z]+$/ && opt ~ /[epcihv]/) return 0
    if (eq) continue
    if (opt in bb_val_opt) { i++; continue }
    if ((opt in bb_bool_opt) || substr(opt, 1, 5) == "--no-") continue
    if (i + 1 <= NF) {
      nextw = $(i + 1)
      if (substr(nextw, 1, 1) == "-") continue
      if (index(nextw, parent)) return 1
      i++
    }
  }
  return 0
}`;
