Component({
  properties: {
    item: {
      type: Object,
      value: {},
    },
  },
  data: {},
  methods: {
    onTap(this: WechatMiniprogram.Component.TrivialInstance) {
      this.triggerEvent('select', this.properties.item)
    },
  },
})
