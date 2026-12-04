// Vast's password manager is deliberately small: it only remembers what a
// person types into Vast's own sign-in dialog, shown when a site asks for a
// username and password natively (HTTP Basic or Digest authentication).
// Website login forms are left to password-manager extensions.

/** A saved site sign-in as Settings lists it. The password never leaves main. */
export interface SavedSiteSignIn {
  id: string
  /** The site's origin, e.g. https://intranet.example.com. */
  origin: string
  /** The authentication realm the site named, if any. */
  realm?: string
  username: string
  createdAt: number
  updatedAt: number
  lastUsedAt?: number
}

export interface PasswordManagerState {
  /** The operating system can encrypt passwords for Vast. */
  available: boolean
  unavailableReason?: string
  items: SavedSiteSignIn[]
  /** Website passwords Vast 1.1.0 saved, kept only to be exported or deleted. */
  legacyWebsitePasswords: number
}

/** One website password Vast 1.1.0 saved, in Chrome's CSV shape. */
export interface LegacyWebsitePassword {
  name: string
  url: string
  username: string
  password: string
  note?: string
}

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
  /** The username and password above come from a saved sign-in, which "Forget" deletes. */
  saved?: boolean
  /** Vast can save this sign-in (keyring available, setting on, not a proxy, not private). */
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
