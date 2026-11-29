import { spawn } from 'node:child_process'

declare const __VAST_INCLUDE_INTERNAL_TEST_HARNESS__: boolean

// Before a saved password is shown, copied or exported, Chrome asks the
// operating system to confirm it is still the same person (Windows Hello,
// Touch ID). Vast does the same on Windows through UserConsentVerifier, and
// remembers a success for a minute, as Chrome does.

const GRACE_MS = 60_000

export type ReauthOutcome = 'verified' | 'cancelled' | 'unavailable'

export type ReauthRunner = (message: string) => Promise<ReauthOutcome>

const HELLO_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Wait-Async($operation, [Type]$type) { $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation)); $task.Wait(-1) | Out-Null; $task.Result }
$verifier = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]
$availability = Wait-Async ($verifier::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
if ($availability -ne 'Available') { Write-Output 'unavailable'; exit 0 }
$result = Wait-Async ($verifier::RequestVerificationAsync($env:VAST_REAUTH_MESSAGE)) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])
if ($result -eq 'Verified') { Write-Output 'verified' } else { Write-Output 'cancelled' }
`

export const windowsHelloRunner: ReauthRunner = (message) => new Promise((resolve) => {
  if (process.platform !== 'win32') {
    resolve('unavailable')
    return
  }
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', HELLO_SCRIPT], {
    env: { ...process.env, VAST_REAUTH_MESSAGE: message.slice(0, 200) },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  let output = ''
  const timer = setTimeout(() => child.kill(), 120_000)
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  child.once('error', () => { clearTimeout(timer); resolve('unavailable') })
  child.once('exit', () => {
    clearTimeout(timer)
    const answer = output.trim().split(/\r?\n/).pop()
    resolve(answer === 'verified' ? 'verified' : answer === 'cancelled' ? 'cancelled' : 'unavailable')
  })
})

/** Test builds may skip the operating-system prompt (never in a release). */
function testOverride(): ReauthOutcome | undefined {
  if (!__VAST_INCLUDE_INTERNAL_TEST_HARNESS__ || !process.env.VAST_TEST_USER_DATA_DIR) return undefined
  const value = process.env.VAST_TEST_PASSWORD_REAUTH
  return value === 'verified' || value === 'cancelled' || value === 'unavailable' ? value : undefined
}

export class PasswordReauth {
  private verifiedAt = 0
  private pending?: Promise<ReauthOutcome>

  constructor(private readonly runner: ReauthRunner = windowsHelloRunner, private readonly now: () => number = Date.now) {}

  /**
   * Confirms the person before passwords are revealed. "unavailable" means
   * the system cannot verify (no Windows Hello); callers then confirm in Vast.
   */
  async verify(message: string): Promise<ReauthOutcome> {
    if (this.now() - this.verifiedAt < GRACE_MS) return 'verified'
    const override = testOverride()
    const outcome = override ?? await (this.pending ??= this.runner(message).finally(() => { this.pending = undefined }))
    if (outcome === 'verified') this.verifiedAt = this.now()
    return outcome
  }

  forget(): void {
    this.verifiedAt = 0
  }
}
