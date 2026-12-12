// yaml-language-server formats through Prettier. The editors never request formatting, so the worker
// leaves Prettier out; this stands in for `prettier/standalone` and its YAML and estree plugins.
export function format(): never {
  throw new Error('YAML formatting is not available in the WebUI editor')
}
