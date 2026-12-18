// Infers date formats from a column's values. A numeric date part above 12 can only be the day,
// so the order of day and month is proven per shape (separator + year position + year length) by the data itself.
// A time of day (HH:MM or HH:MM:SS after a space or 'T') is understood; time zones and fractions of a second are not.

const NUMERIC_DATE = /^(\d{1,4})([/.-])(\d{1,2})\2(\d{1,4})(?:[ T](\d{1,2}):\d{2}(?::\d{2})?)?$/
const MONTH_NAME_FORMATS = ['%b %d, %Y', '%B %d, %Y', '%d %b %Y', '%d %B %Y']
const TIME_SUFFIXES = [' %H:%M:%S', ' %H:%M', 'T%H:%M:%S', 'T%H:%M']
const TIME_PATTERN = '(?:[ T]\\d{1,2}:\\d{2}(?::\\d{2})?)?' // regex fragment valid in JS and DuckDB

// 'a' is the earlier non-year part, 'b' the later one.
export function readNumericDate(value) {
    const match = NUMERIC_DATE.exec(value)
    if (!match) return null
    const [, first, separator, middle, last, hour] = match
    const hasTime = hour !== undefined
    if (first.length === 4 && last.length <= 2) return { separator, yearFirst: true, yearDigits: 4, a: Number(middle), b: Number(last), hasTime }
    if (last.length === 4 && first.length <= 2) return { separator, yearFirst: false, yearDigits: 4, a: Number(first), b: Number(middle), hasTime }
    // A two-digit year is assumed to be the last part. Not with '.', which also separates version numbers like 2.0.15.
    if (separator !== '.' && first.length <= 2 && last.length === 2) {
        return { separator, yearFirst: false, yearDigits: 2, a: Number(first), b: Number(middle), hasTime }
    }
    return null
}

const escapeSeparator = (separator) => (separator === '.' || separator === '-' ? `\\${separator}` : separator)

// Regex (valid in JS and DuckDB) matching one shape; aGroup and bGroup are the capture groups of the non-year parts.
function shapeRegex({ separator, yearFirst, yearDigits }) {
    const s = escapeSeparator(separator)
    const year = `(\\d{${yearDigits}})`
    return yearFirst
        ? { pattern: `^${year}${s}(\\d{1,2})${s}(\\d{1,2})${TIME_PATTERN}$`, aGroup: 2, bGroup: 3 }
        : { pattern: `^(\\d{1,2})${s}(\\d{1,2})${s}${year}${TIME_PATTERN}$`, aGroup: 1, bGroup: 2 }
}

function formatFor({ separator, yearFirst, yearDigits }, aIsDay) {
    const [a, b] = aIsDay ? ['%d', '%m'] : ['%m', '%d']
    const year = yearDigits === 2 ? '%y' : '%Y'
    return yearFirst ? `${year}${separator}${a}${separator}${b}` : `${a}${separator}${b}${separator}${year}`
}

const label = (format) => format.replaceAll('%d', 'DD').replaceAll('%m', 'MM').replaceAll('%Y', 'YYYY').replaceAll('%y', 'YY')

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

// Returns the strptime formats to try, per-shape details (proven or not, notes, regex) for numeric dates,
// and whether any value has a time of day (then the column must become a TIMESTAMP, not a DATE).
export function inferDateFormats(values) {
    const byShape = new Map()
    let hasTime = false
    for (const value of values) {
        const parts = readNumericDate(value)
        if (!parts) continue
        hasTime ||= parts.hasTime
        const key = `${parts.separator}|${parts.yearFirst}|${parts.yearDigits}`
        const shape = byShape.get(key) ?? {
            separator: parts.separator, yearFirst: parts.yearFirst, yearDigits: parts.yearDigits, aAbove12: 0, bAbove12: 0
        }
        if (parts.a > 12) shape.aAbove12++
        if (parts.b > 12) shape.bAbove12++
        byShape.set(key, shape)
    }
    const shapes = [...byShape.values()].map(describeShape)
    // %Y accepts a two-digit year and reads it literally ('26' becomes the year 26), while %y accepts only two
    // digits, so two-digit shapes must be tried first.
    const ordered = [...shapes.filter((shape) => shape.yearDigits === 2), ...shapes.filter((shape) => shape.yearDigits === 4)]
    const withTime = (format) => (hasTime ? [format, ...TIME_SUFFIXES.map((suffix) => `${format}${suffix}`)] : [format])
    return { formats: [...ordered.flatMap((shape) => shape.formats.flatMap(withTime)), ...MONTH_NAME_FORMATS], shapes, hasTime }
}
