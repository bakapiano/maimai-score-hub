import { probeMiniProgramBoundOnLaunch } from './utils/mpAuth'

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
})
