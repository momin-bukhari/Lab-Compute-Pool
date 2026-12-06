/**
 * Joins class names, dropping the falsy ones.
 *
 * A conditional class list is written as `cx('base', condition && 'extra')`, so
 * a class that does not apply is simply absent from the string rather than
 * being an empty class in the attribute.
 */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}
