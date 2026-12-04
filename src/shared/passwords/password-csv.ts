// Chrome's password CSV (name,url,username,password,note), used only for the
// one-time export of the website passwords Vast 1.1.0 saved. Password-manager
// extensions and other browsers import this format.

export interface PasswordCsvItem {
  url: string
  username: string
  password: string
  name?: string
  note?: string
}

/** A quoted cell; a leading =, +, - or @ is neutralised so spreadsheets do not run it. */
export function passwordCsvCell(value: string | number | undefined): string {
  const text = String(value ?? '')
  const spreadsheetSafe = /^[=+\-@]/.test(text) ? `'${text}` : text
  return `"${spreadsheetSafe.replace(/"/g, '""')}"`
}

export function passwordCsv(items: PasswordCsvItem[]): string {
  const rows = [['name', 'url', 'username', 'password', 'note'].join(',')]
  for (const item of items) {
    rows.push([item.name ?? '', item.url, item.username, item.password, item.note ?? ''].map(passwordCsvCell).join(','))
  }
  return `${rows.join('\r\n')}\r\n`
}
