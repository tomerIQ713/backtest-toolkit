// Line diff (LCS) for comparing strategy versions, plus a summary of changed values ("rr: 2.0 → 2.5").

export type Op = { kind: 'same' | 'add' | 'del'; text: string; a?: number; b?: number }

export function diffLines(before: string, after: string): Op[] {
  const a = before.replace(/\r/g, '').split('\n')
  const b = after.replace(/\r/g, '').split('\n')
  // trim the common head and tail so the table stays small for typical edits
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const A = a.slice(head, a.length - tail), B = b.slice(head, b.length - tail)
  const n = A.length, m = B.length
  const L: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const out: Op[] = a.slice(0, head).map((text, k) => ({ kind: 'same', text, a: k + 1, b: k + 1 }))
  let i = 0, j = 0
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) {
      out.push({ kind: 'same', text: A[i], a: head + i + 1, b: head + j + 1 })
      i++
      j++
    } else if (i < n && (j === m || L[i + 1][j] >= L[i][j + 1])) {
      // removals before additions, like a unified diff
      out.push({ kind: 'del', text: A[i], a: head + i + 1 })
      i++
    } else {
      out.push({ kind: 'add', text: B[j], b: head + j + 1 })
      j++
    }
  }
  a.slice(a.length - tail).forEach((text, k) => out.push({ kind: 'same', text, a: a.length - tail + k + 1, b: b.length - tail + k + 1 }))
  return out
}

const ASSIGN = /^\s*(?:(?:var|varip)\s+)?(?:(?:int|float|bool|string|color)\s+)?([A-Za-z_][\w.]*)\s*(?::=|=(?!=))\s*(.+?)\s*(?:\/\/.*)?$/

/** What a value reads as: an input's default (first argument), or the expression itself. */
function valueOf(rhs: string): { value: string; title?: string } {
  const m = rhs.match(/^input(?:\.\w+)?\(\s*([^,)]+)(?:\s*,\s*(?:title\s*=\s*)?["']([^"']*)["'])?/)
  return m ? { value: m[1].trim(), title: m[2] } : { value: rhs }
}

export type Change = { name: string; from?: string; to?: string }

/** Assignments whose value changed, was added or removed, keyed by variable name. */
export function changedValues(ops: Op[]): Change[] {
  const del = new Map<string, string>(), add = new Map<string, string>()
  for (const o of ops) {
    if (o.kind === 'same') continue
    const m = o.text.match(ASSIGN)
    if (m) (o.kind === 'del' ? del : add).set(m[1], m[2])
  }
  const out: Change[] = []
  for (const [name, rhs] of add) {
    const before = del.get(name)
    const b = valueOf(rhs)
    const label = b.title ? `${b.title} (${name})` : name
    if (before === undefined) out.push({ name: label, to: b.value })
    else if (valueOf(before).value !== b.value) out.push({ name: label, from: valueOf(before).value, to: b.value })
  }
  for (const [name, rhs] of del) if (!add.has(name)) out.push({ name, from: valueOf(rhs).value })
  return out
}

export const diffStats = (ops: Op[]) => ({ added: ops.filter((o) => o.kind === 'add').length, removed: ops.filter((o) => o.kind === 'del').length })
