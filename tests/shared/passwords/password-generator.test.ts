import assert from 'node:assert/strict'
import test from 'node:test'

import { generatePassword, generatedPasswordLength, isWeakPassword } from '../../../src/shared/passwords/password-generator.ts'

test('generated passwords are 15 characters with every character class and no look-alikes', () => {
  for (let index = 0; index < 200; index += 1) {
    const password = generatePassword()
    assert.equal(password.length, 15)
    assert.match(password, /[a-z]/)
    assert.match(password, /[A-Z]/)
    assert.match(password, /[2-9]/)
    assert.match(password, /[-_.:!]/)
    assert.doesNotMatch(password, /[lIOo01]/)
  }
})

test('generated passwords respect a field\'s maxlength and minlength', () => {
  assert.equal(generatedPasswordLength(12), 12)
  assert.equal(generatedPasswordLength(undefined, 20), 20)
  assert.equal(generatedPasswordLength(2), 4)
  assert.equal(generatedPasswordLength(undefined, 500), 64)
  assert.equal(generatePassword({ maxLength: 8 }).length, 8)
})

test('generated passwords differ', () => {
  const seen = new Set(Array.from({ length: 100 }, () => generatePassword()))
  assert.equal(seen.size, 100)
})

test('weak passwords: short, common or one kind of character', () => {
  for (const weak of ['short', 'password1', 'qwerty123', 'abcdefghij']) assert.equal(isWeakPassword(weak), true, weak)
  for (const strong of ['correct-horse-battery', 'Z4!_uv5bTp8K6hx', 'longer passphrase with spaces']) assert.equal(isWeakPassword(strong), false, strong)
})
