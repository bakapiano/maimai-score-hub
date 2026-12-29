import { buildProfileCardView, ProfileCardView } from '../../utils/profileView'
import { UserProfile } from '../../utils/types'

Component({
  options: {
    addGlobalClass: true,
  },
  properties: {
    profile: {
      type: Object,
      value: {} as NonNullable<UserProfile['profile']>,
    },
    themeClass: {
      type: String,
      value: '',
    },
  },
  data: {
    view: null as ProfileCardView | null,
    avatarLoaded: false,
  },
  observers: {
    profile(next: UserProfile['profile'] | null) {
      if (!next || Object.keys(next).length === 0) {
        this.setData({ view: null, avatarLoaded: false })
        return
      }
      const view = buildProfileCardView(next)
      const keepLoaded = Boolean(
        view.avatarUrl &&
          this.data.view?.avatarUrl === view.avatarUrl &&
          this.data.avatarLoaded,
      )
      this.setData({ view, avatarLoaded: keepLoaded })
    },
  },
  methods: {
    onAvatarLoad() {
      if (!this.data.avatarLoaded) {
        this.setData({ avatarLoaded: true })
      }
    },
    onAvatarError() {
      if (this.data.avatarLoaded) {
        this.setData({ avatarLoaded: false })
      }
    },
  },
})
