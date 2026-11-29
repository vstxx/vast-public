// Strong passwords for new-password fields, shaped like Chrome's: 15
// characters from lowercase, uppercase, digits and "-_.:!", at least one of
// each, without characters that are easy to confuse (l, I, O, o, 0, 1).

const LOWER = 'abcdefghijkmnpqrstuvwxyz'
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const DIGITS = '23456789'
const SYMBOLS = '-_.:!'
const CLASSES = [LOWER, UPPER, DIGITS, SYMBOLS]
const DEFAULT_LENGTH = 15
const MAX_LENGTH = 64

export type RandomIndex = (exclusiveMax: number) => number

function cryptoRandomIndex(exclusiveMax: number): number {
  // Rejection sampling keeps the distribution uniform.
  const limit = Math.floor(0x1_0000_0000 / exclusiveMax) * exclusiveMax
  const buffer = new Uint32Array(1)
  for (;;) {
    globalThis.crypto.getRandomValues(buffer)
    if (buffer[0] < limit) return buffer[0] % exclusiveMax
  }
}

/** The length to generate for a field's own limits (maxlength, minlength). */
export function generatedPasswordLength(maxLength?: number, minLength?: number): number {
  let length = DEFAULT_LENGTH
  if (minLength && minLength > length) length = Math.min(MAX_LENGTH, minLength)
  if (maxLength && maxLength > 0 && maxLength < length) length = maxLength
  return Math.max(4, length)
}

export function generatePassword(options: { maxLength?: number; minLength?: number } = {}, random: RandomIndex = cryptoRandomIndex): string {
  const length = generatedPasswordLength(options.maxLength, options.minLength)
  const all = CLASSES.join('')
  const characters = CLASSES.map((set) => set[random(set.length)])
  while (characters.length < length) characters.push(all[random(all.length)])
  // Fisher-Yates, so the guaranteed characters are not always first.
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const swap = random(index + 1)
    ;[characters[index], characters[swap]] = [characters[swap], characters[index]]
  }
  return characters.slice(0, length).join('')
}

const COMMON = new Set([
  'password', 'password1', '123456', '12345678', '123456789', '1234567890', 'qwerty', 'qwerty123', 'abc123',
  'letmein', 'welcome', 'admin', 'iloveyou', 'monkey', 'dragon', '111111', '000000', 'football', 'baseball', 'sunshine'
])

/** Chrome's checkup calls a password weak when it is short, common or one kind of character. */
export function isWeakPassword(password: string): boolean {
  if (password.length < 8) return true
  if (COMMON.has(password.toLowerCase())) return true
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].filter((pattern) => pattern.test(password)).length
  return password.length < 12 && kinds < 2
}
