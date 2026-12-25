import { compare, csv, readRun } from './stats.mjs'
import { writeFileSync } from 'node:fs'

const [before, after, file] = process.argv.slice(2)
if (!file) throw Error('node tools/perf/summary.mjs <before> <after> <output.csv>')
const rows = compare(readRun(before), readRun(after))
writeFileSync(file, csv({ '前后对照': rows }))
for (const { label, name, unit, before: a, after: b, change } of rows) {
  console.log(label, name, unit, a.median.toFixed(3), b.median.toFixed(3), change?.toFixed(2) + '%')
}
