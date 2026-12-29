App<IAppOption>({
  globalData: {
    needRefresh: false,
    pendingScoreTab: '',
    pendingBindTicket: '',
    mpSilentChecked: false,
  },
  onLaunch() {
    // Minimal bootstrap; pages enforce RequireAuth and load data lazily on show
  },
})
