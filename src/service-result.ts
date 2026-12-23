/**
 * `fb.service.<endpoint>.<method>()` RETURNS an Error when the host refuses; it
 * doesn't throw one. So a caller that only catches takes a refusal for a
 * success: the role editor said "Role updated" about a change the host had
 * refused (2026-12-23, #5037).
 *
 * `orThrow` turns one into the other, with the host's own words: its answer is
 * `{ error, message, … }` as JSON, and `message` is the part for a person.
 */
export function orThrow<T>(result: T | Error): T {
  if (!(result instanceof Error)) return result
  throw new Error(refusalMessage(result.message))
}

export function refusalMessage(text: string): string {
  try {
    const answer = JSON.parse(text)
    if (typeof answer?.message === 'string' && answer.message) {
      return answer.message
    }
  } catch {
    // not JSON: the text is all there is
  }
  return text || 'the host refused, and did not say why'
}
