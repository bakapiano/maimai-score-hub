import { pickIcons } from '../../utils/icons'

Component({
  properties: {
    text: {
      type: String,
      value: '登录后查看内容',
    },
    buttonText: {
      type: String,
      value: '前往登录',
    },
    icon: {
      type: String,
      value: 'lock',
    },
    isDark: {
      type: Boolean,
      value: false,
    },
  },

  data: {
    icons: pickIcons(['lock', 'lockDark', 'user', 'userDark']),
  },

  methods: {
    onTapLogin() {
      this.triggerEvent('login')
    },
  },
})
