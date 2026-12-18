// Infers date formats from a column's values. A numeric date part above 12 can only be the day,
// so the order of day and month is proven per shape (separator + year position) by the data itself.

const NUMERIC_DATE = /^(\d{1,4})([/.-])(\d{1,2})\2(\d{1,4})$/
const MONTH_NAME_FORMATS = ['%b %d, %Y', '%B %d, %Y', '%d %b %Y', '%d %B %Y']

// 'a' is the earlier non-year part, 'b' the later one.
export function readNumericDate(value) {
    const match = NUMERIC_DATE.exec(value)
    if (!match) return null
    const [, first, separator, middle, last] = match
    if (first.length === 4 && last.length <= 2) return { separator, yearFirst: true, a: Number(middle), b: Number(last) }
    if (last.length === 4 && first.length <= 2) return { separator, yearFirst: false, a: Number(first), b: Number(middle) }
    return null
}

const escapeSeparator = (separator) => (separator === '.' || separator === '-' ? `\\${separator}` : separator)

// Regex (valid in JS and DuckDB) matching one shape; aGroup and bGroup are the capture groups of the non-year parts.
function shapeRegex({ separator, yearFirst }) {
    const s = escapeSeparator(separator)
    return yearFirst
        ? { pattern: `^(\\d{4})${s}(\\d{1,2})${s}(\\d{1,2})$`, aGroup: 2, bGroup: 3 }
        : { pattern: `^(\\d{1,2})${s}(\\d{1,2})${s}(\\d{4})$`, aGroup: 1, bGroup: 2 }
}

function formatFor({ separator, yearFirst }, aIsDay) {
    const [a, b] = aIsDay ? ['%d', '%m'] : ['%m', '%d']
    return yearFirst ? `%Y${separator}${a}${separator}${b}` : `${a}${separator}${b}${separator}%Y`
}

const label = (format) => format.replaceAll('%d', 'DD').replaceAll('%m', 'MM').replaceAll('%Y', 'YYYY')

function describeShape(shape) {
    const { yearFirst, aAbove12, bAbove12 } = shape
    const partName = (isA) => (yearFirst ? (isA ? 'a middle part' : 'a last part') : (isA ? 'a first part' : 'a second part'))
    const defaultAIsDay = !yearFirst // year last is day-first, year first is ISO (month then day)
    const proven = (aAbove12 > 0) !== (bAbove12 > 0)

    if (proven) {
        const aIsDay = aAbove12 > 0
        const format = formatFor(shape, aIsDay)
        const count = aIsDay ? aAbove12 : bAbove12
        return { ...shape, ...shapeRegex(shape), proven, formats: [format], note: `${label(format)} (${count} value${count === 1 ? '' : 's'} with ${partName(aIsDay)} above 12)` }
    }

    const primary = formatFor(shape, defaultAIsDay)
    if (aAbove12 === 0) {
        return { ...shape, ...shapeRegex(shape), proven, formats: [primary], note: `${label(primary)} (assumed, no value above 12)` }
    }
    const secondary = formatFor(shape, !defaultAIsDay)
    return {
        ...shape, ...shapeRegex(shape), proven, formats: [primary, secondary],
        note: `${label(primary)} first, then ${label(secondary)} (conflicting evidence)`
    }
}

// Returns the strptime formats to try, plus per-shape details (proven or not, notes, regex) for numeric dates.
export function inferDateFormats(values) {
    const byShape = new Map()
    for (const value of values) {
        const parts = readNumericDate(value)
        if (!parts) continue
        const key = `${parts.separator}|${parts.yearFirst}`
        const shape = byShape.get(key) ?? { separator: parts.separator, yearFirst: parts.yearFirst, aAbove12: 0, bAbove12: 0 }
        if (parts.a > 12) shape.aAbove12++
        if (parts.b > 12) shape.bAbove12++
        byShape.set(key, shape)
    }
    const shapes = [...byShape.values()].map(describeShape)
    return { formats: [...shapes.flatMap((shape) => shape.formats), ...MONTH_NAME_FORMATS], shapes }
}
