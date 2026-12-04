import assert from 'node:assert/strict'
import test from 'node:test'

import { passwordCsv, passwordCsvCell } from '../../../src/shared/passwords/password-csv.ts'

test('password CSV export writes Chrome\'s columns, quoted', () => {
  assert.equal(
    passwordCsv([{ name: 'example.com', url: 'https://example.com', username: 'alice', password: 'sec,"ret"', note: 'work' }]),
    'name,url,username,password,note\r\n"example.com","https://example.com","alice","sec,""ret""","work"\r\n'
  )
})

test('password CSV export neutralizes spreadsheet formulas before quoting', () => {
  assert.equal(passwordCsvCell('=HYPERLINK("https://evil.test")'), '"\'=HYPERLINK(""https://evil.test"")"')
  assert.equal(passwordCsvCell('+SUM(1,1)'), '"\'+SUM(1,1)"')
  assert.equal(passwordCsvCell('-1+2'), '"\'-1+2"')
  assert.equal(passwordCsvCell('@cmd'), '"\'@cmd"')
  assert.equal(passwordCsvCell(' ordinary "value"'), '" ordinary ""value"""')
})
