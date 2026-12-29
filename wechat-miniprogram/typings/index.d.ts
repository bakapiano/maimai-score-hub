/// <reference path="./types/index.d.ts" />

interface IAppOption {
  globalData: {
    needRefresh: boolean
    pendingScoreTab: string
    pendingBindTicket?: string
    mpSilentChecked?: boolean
  }
}
