// Which capture devices a page is using right now, for Vast's tab and
// address-bar indicators, and a browser-owned Stop.
//
// Electron has no equivalent of Chrome's MediaStreamCaptureIndicator, so the
// page's main world reports the live tracks it obtained from getUserMedia and
// getDisplayMedia. The main process shows a tab as capturing from the moment
// a camera or microphone is granted until this tracker reports that every
// track ended, so a page that bypasses the tracker stays marked (fail
// visible). Stop ends every tracked track, as Chrome's "Stop" does.

export const CAPTURE_STATE_EVENT_PREFIX = 'vast-capture-state:'
export const CAPTURE_STOP_EVENT = 'vast-capture-stop'

export interface CaptureKinds {
  camera: boolean
  microphone: boolean
  screen: boolean
}

/** Event name for a state: three flags, e.g. "vast-capture-state:101". */
export function captureStateEventName(state: CaptureKinds): string {
  return `${CAPTURE_STATE_EVENT_PREFIX}${state.camera ? 1 : 0}${state.microphone ? 1 : 0}${state.screen ? 1 : 0}`
}

export function parseCaptureStateEvent(name: string): CaptureKinds | undefined {
  if (!name.startsWith(CAPTURE_STATE_EVENT_PREFIX)) return undefined
  const flags = name.slice(CAPTURE_STATE_EVENT_PREFIX.length)
  if (!/^[01]{3}$/.test(flags)) return undefined
  return { camera: flags[0] === '1', microphone: flags[1] === '1', screen: flags[2] === '1' }
}

/** Every state's event name, for the isolated-world listener. */
export function allCaptureStateEventNames(): string[] {
  const names: string[] = []
  for (let bits = 0; bits < 8; bits++) {
    names.push(captureStateEventName({ camera: Boolean(bits & 4), microphone: Boolean(bits & 2), screen: Boolean(bits & 1) }))
  }
  return names
}

/** Runs in the page's main world at document start; must stay self-contained. */
export function installCaptureTracker(): void {
  try {
    const prefix = 'vast-capture-state:'
    const stopEvent = 'vast-capture-stop'
    const devices = typeof MediaDevices === 'function' ? MediaDevices.prototype : undefined
    const trackProto = typeof MediaStreamTrack === 'function' ? MediaStreamTrack.prototype : undefined
    if (!devices || !trackProto) return
    const tracks = new Map<MediaStreamTrack, 'camera' | 'microphone' | 'screen'>()
    let last = ''
    const publish = (): void => {
      let camera = 0
      let microphone = 0
      let screen = 0
      for (const [track, kind] of tracks) {
        if (track.readyState === 'ended') {
          tracks.delete(track)
          continue
        }
        if (kind === 'camera') camera = 1
        else if (kind === 'microphone') microphone = 1
        else screen = 1
      }
      const name = `${prefix}${camera}${microphone}${screen}`
      if (name === last) return
      last = name
      try {
        globalThis.dispatchEvent(new Event(name))
      } catch {
        // Reporting is best effort.
      }
    }
    const adopt = (stream: MediaStream, display: boolean): MediaStream => {
      try {
        for (const track of stream.getTracks()) {
          tracks.set(track, display ? 'screen' : track.kind === 'video' ? 'camera' : 'microphone')
          track.addEventListener('ended', publish)
        }
        publish()
      } catch {
        // Keep the stream working even if it cannot be tracked.
      }
      return stream
    }
    const wrap = (name: 'getUserMedia' | 'getDisplayMedia', display: boolean): void => {
      const native = devices[name] as ((this: MediaDevices, constraints?: MediaStreamConstraints) => Promise<MediaStream>) | undefined
      if (typeof native !== 'function') return
      const { [name]: wrapped } = {
        [name](this: MediaDevices, constraints?: MediaStreamConstraints): Promise<MediaStream> {
          return native.call(this, constraints).then((stream) => adopt(stream, display))
        }
      }
      Object.defineProperty(devices, name, { configurable: true, writable: true, value: wrapped })
    }
    wrap('getUserMedia', false)
    wrap('getDisplayMedia', true)
    // A page stopping its own track does not fire "ended".
    const nativeStop = trackProto.stop
    const nativeClone = trackProto.clone
    Object.defineProperty(trackProto, 'stop', {
      configurable: true,
      writable: true,
      value: { stop(this: MediaStreamTrack): void {
        nativeStop.call(this)
        if (tracks.has(this)) publish()
      } }.stop
    })
    Object.defineProperty(trackProto, 'clone', {
      configurable: true,
      writable: true,
      value: { clone(this: MediaStreamTrack): MediaStreamTrack {
        const copy = nativeClone.call(this)
        const kind = tracks.get(this)
        if (kind) {
          tracks.set(copy, kind)
          copy.addEventListener('ended', publish)
        }
        return copy
      } }.clone
    })
    // Vast's Stop: end every capture this document holds.
    globalThis.addEventListener(stopEvent, () => {
      for (const track of [...tracks.keys()]) {
        try {
          nativeStop.call(track)
          // As when Chrome's Stop ends a capture, the page hears "ended".
          track.dispatchEvent(new Event('ended'))
        } catch {
          // Already ended.
        }
      }
      publish()
    })
  } catch {
    // Leave capture APIs untouched.
  }
}
