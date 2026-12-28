Component({
  properties: {
    item: {
      type: Object,
      value: {},
    },
    dark: {
      type: Boolean,
      value: false,
    },
  },
  data: {},
  methods: {
    onTap(this: WechatMiniprogram.Component.TrivialInstance) {
      this.triggerEvent('select', this.properties.item)
    },
  },
})
