// Text that came from a person and is shown somewhere they don't control: a name in a terminal
// prompt, in a list, in an email. Lives in this package because the server and the CLI both use it.
//
// Removes what can change how surrounding text looks rather than being part of it:
// - C0 controls (ESC starts terminal escape sequences; CR and backspace overwrite what's shown)
//   and DEL
// - C1 controls (U+0080–U+009F; U+009B is a one-character escape-sequence start in some terminals)
// - Unicode direction overrides and isolates (U+202A–U+202E, U+2066–U+2069), which reorder text so
//   it reads differently than it is, plus the invisible direction marks (U+200E, U+200F, U+061C)
// - line and paragraph separators (U+2028, U+2029)
//
// A tab or line break becomes a space, so "Login\nflow" stays two words. Everything else is kept,
// including zero-width joiners, which emoji like 👩‍💻 are built with.
const BREAKS = /[\t\n\v\f\r\u2028\u2029]+/g
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

export function stripControlChars(text: string): string {
  return text.replace(BREAKS, ' ').replace(CONTROLS, '')
}
