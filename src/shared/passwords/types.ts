export type SavedPasswordKind = 'form' | 'http-auth'

/** A saved login as the manager page lists it. The password never leaves main unless revealed. */
export interface SavedPassword {
  id: string
  /** Sign-on origin, e.g. https://accounts.example.com. */
  origin: string
  kind: SavedPasswordKind
  /** HTTP authentication realm (kind http-auth). */
  realm?: string
  username: string
  note?: string
  createdAt: number
  updatedAt: number
  lastUsedAt?: number
  timesUsed: number
}

export interface PasswordInsights {
  /** Ids of entries whose password is weak. */
  weak: string[]
  /** Ids of entries whose password is used on more than one site. */
  reused: string[]
}

export interface PasswordManagerState {
  /** The operating system can encrypt passwords for Vast. */
  available: boolean
  unavailableReason?: string
  /** Saving and filling are on: Vast's setting, and no extension turned them off. */
  enabled: boolean
  /** A password-manager extension turned off the browser's own manager. */
  managedByExtension?: { id: string; name: string }
  items: SavedPassword[]
  neverSaved: string[]
  insights: PasswordInsights
}

export interface ViewportRect {
  x: number
  y: number
  width: number
  height: number
}

export type PasswordFieldRole = 'username' | 'password' | 'new-password'

/** Guest preload -> main: a login field got focus or was typed into. */
export interface PasswordFieldFocus {
  fieldToken: string
  role: PasswordFieldRole
  rect: ViewportRect
  /** What is typed in the username field, to filter the accounts shown. */
  typed: string
  maxLength?: number
  minLength?: number
}

export interface PasswordSuggestion {
  id: string
  username: string
  /** Shown when the login was saved for a related site (another subdomain). */
  fromOrigin?: string
}

/** Main -> browser chrome: the account dropdown under a field. */
export interface PasswordSuggestionsPayload {
  sessionId: string
  webContentsId: number
  rect: ViewportRect
  host: string
  role: PasswordFieldRole
  suggestions: PasswordSuggestion[]
  /** A strong password proposed for a new-password field. */
  generated?: string
  filter: string
}

export type PasswordSaveMode = 'save' | 'update'

/** Main -> browser chrome: "Save password?" / "Update password?". */
export interface PasswordSaveOffer {
  offerId: string
  webContentsId: number
  host: string
  mode: PasswordSaveMode
  kind: SavedPasswordKind
  username: string
  passwordLength: number
  /** Already saved (generated passwords are saved without asking). */
  saved?: boolean
}

export type PasswordOfferAction = 'save' | 'never' | 'dismiss'

export interface HttpAuthRequest {
  id: string
  /** Host (and port) asking, as shown to the person. */
  host: string
  realm?: string
  isProxy: boolean
  scheme: string
  /** The credentials would travel without TLS. */
  insecure: boolean
  username?: string
  password?: string
  /** The username and password above come from a saved login, which "Forget" deletes. */
  saved?: boolean
  /** Vast can save this login (keyring available, saving on, not a proxy). */
  canRemember: boolean
}

export interface ClientCertificateChoice {
  id: string
  subject: string
  issuer: string
  validTo: number
  serialNumber: string
}

export interface ClientCertificateRequest {
  id: string
  host: string
  certificates: ClientCertificateChoice[]
}

export interface PasswordImportResult {
  added: number
  updated: number
  unchanged: number
  skipped: number
}
