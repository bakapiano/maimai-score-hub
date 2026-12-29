Component({
  properties: {
    compact: {
      type: Boolean,
      value: false,
    },
    barsOnly: {
      type: Boolean,
      value: false,
    },
    size: {
      type: String,
      value: 'md',
    },
    color: {
      type: String,
      value: '',
    },
    centered: {
      type: Boolean,
      value: false,
    },
    minHeight: {
      type: String,
      value: '',
    },
  },

  data: {
    toneClass: '',
  },

  observers: {
    color(val: string) {
      this.syncTone(val)
    },
  },

  lifetimes: {
    attached() {
      this.syncTone(this.properties.color as string)
    },
  },

  methods: {
    syncTone(val: string) {
      const c = (val || '').trim().toLowerCase()
      const toneClass =
        c === 'orange'
          ? 'tone-orange'
          : c === 'gray'
            ? 'tone-gray'
            : c === 'green'
              ? 'tone-green'
              : c === 'red'
                ? 'tone-red'
                : ''
      if (toneClass !== this.data.toneClass) {
        this.setData({ toneClass })
      }
    },
  },
})
