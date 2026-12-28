App<IAppOption>({
  globalData: {
    needRefresh: false,
    pendingScoreTab: '',
  },
  onLaunch() {
    // Minimal bootstrap; pages enforce RequireAuth and load data lazily on show
  },
})
