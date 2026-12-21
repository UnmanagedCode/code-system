// cc's `readDirs` argv, spelled out independently of
// src/launcher/admission.mjs — a table checked against itself proves nothing.
// tests/cc-derivations.test.mjs checks this copy against cc. No tests of its own.

const FIELDS = '%y\\t%m\\t%s\\t%T@\\0%l\\0%f\\0';

const SCRIPT = `F=$1; M=$2; shift 2; exec 3>&1
for a do
  p=\${a#?}
  printf '#r\\0'
  e=$(find "$p" -maxdepth 0 -printf "$F" 2>&1 >&3); r=$?
  printf '#s%s\\0%s\\0' "$r" "$e"
  case $a in L*) ;; *) continue ;; esac
  [ "$r" = 0 ] && [ -d "$p" ] && [ ! -L "$p" ] || continue
  n=$(find "$p/." -mindepth 1 -maxdepth 1 -printf . 2>/dev/null | wc -c)
  if [ "$n" -gt "$M" ]; then printf '#o\\0'; continue; fi
  e=$(find "$p/." -mindepth 1 -maxdepth 1 -printf "$F" 2>&1 >&3); r=$?
  printf '#l%s\\0%s\\0' "$r" "$e"
done`;

/** @param {...string} operands `L<abs path>` (list) or `S<abs path>` (stat only) */
export const readDirsArgv = (...operands) => [
  'env', 'LC_ALL=C', 'sh', '-c', SCRIPT, 'sh', FIELDS, '1000', ...operands,
];
