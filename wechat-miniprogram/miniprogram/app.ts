import { probeMiniProgramBoundOnLaunch } from './utils/mpAuth'
import { flushObservability, recordJsError } from './utils/observability'

App<IAppOption>({
  globalData: {
    needRefresh: false,
    pendingScoreTab: '',
    pendingBindTicket: '',
    mpSilentChecked: false,
  },
  onLaunch() {
    // Probe bound mini program OpenID silently on launch; shows bottom sheet only if bound.
    void probeMiniProgramBoundOnLaunch()
  },
  onHide() {
    flushObservability()
  },
  onError(msg: string) {
    recordJsError(msg)
  },
  onUnhandledRejection(res: { reason: unknown }) {
    recordJsError(res?.reason)
  },
})
