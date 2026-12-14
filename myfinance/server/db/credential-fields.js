/**
 * Which parts of a stored login may be shown in the edit form, and how an edit
 * is merged into what is already stored.
 *
 * Only the IDENTIFYING fields (username, ID number, card digits, e-mail, phone)
 * are ever sent back to the browser — never a password, and never a token the
 * app saved itself (OneZero's otpLongTermToken). This is an allow-list on
 * purpose: a key we don't know about stays on the server.
 */

export const VISIBLE_CREDENTIAL_KEYS = ['username', 'userCode', 'id', 'num', 'email', 'card6Digits', 'phoneNumber']

/** The fields of a decrypted login that the edit form may display. */
export function visibleCredentialFields(creds) {
  const out = {}
  for (const k of VISIBLE_CREDENTIAL_KEYS) {
    if (creds && typeof creds[k] === 'string' && creds[k] !== '') out[k] = creds[k]
  }
  return out
}

/**
 * Merge an edit into the stored login. An empty field means "keep what is
 * stored" — so a password the user left blank is not wiped, and a saved
 * OneZero token survives an edit of the e-mail.
 * When the bank/card type changed, nothing old is kept: the fields differ.
 */
export function mergeCredentials(stored, incoming, { sourceChanged = false } = {}) {
  const base = sourceChanged ? {} : { ...(stored || {}) }
  for (const [k, v] of Object.entries(incoming || {})) {
    if (v !== undefined && v !== null && String(v) !== '') base[k] = v
  }
  return base
}
