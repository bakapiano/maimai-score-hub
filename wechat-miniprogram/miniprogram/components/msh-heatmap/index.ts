import { buildHeatmapGrid, HeatmapWeekView } from '../../utils/history'
import { pickIcons } from '../../utils/icons'
import { ScoreHistoryDayOption } from '../../utils/types'

Component({
  properties: {
    days: {
      type: Array,
      value: [] as ScoreHistoryDayOption[],
    },
    selectedDay: {
      type: String,
      value: '',
    },
    dayStartHour: {
      type: Number,
      value: 6,
    },
    embedded: {
      type: Boolean,
      value: false,
    },
    readOnly: {
      type: Boolean,
      value: false,
    },
    hideFooter: {
      type: Boolean,
      value: false,
    },
    weeksCount: {
      type: Number,
      value: 0,
    },
  },

  data: {
    weeks: [] as HeatmapWeekView[],
    activeDays: 0,
    totalChanges: 0,
    pageOffset: 0,
    canPageEarlier: false,
    canPageNewer: false,
    icons: pickIcons(['chevronLeft', 'chevronRight']),
  },

  observers: {
    'days, selectedDay, dayStartHour, weeksCount, embedded'(
      this: WechatMiniprogram.Component.TrivialInstance,
    ) {
      this.recomputeGrid(this.data.pageOffset)
    },
  },

  methods: {
    recomputeGrid(
      this: WechatMiniprogram.Component.TrivialInstance,
      nextOffset: number,
    ) {
      const days = this.properties.days as ScoreHistoryDayOption[]
      const selectedDay = this.properties.selectedDay as string
      const dayStartHour = (this.properties.dayStartHour as number) || 6
      const embedded = Boolean(this.properties.embedded)
      const propWeeks = Number(this.properties.weeksCount || 0)
      const weeksCount = propWeeks > 0 ? propWeeks : embedded ? 26 : 22

      const built = buildHeatmapGrid(
        Array.isArray(days) ? days : [],
        dayStartHour,
        selectedDay || '',
        weeksCount,
        nextOffset,
      )
      this.setData({
        weeks: built.weeks,
        activeDays: built.activeDays,
        totalChanges: built.totalChanges,
        pageOffset: nextOffset,
        canPageEarlier: built.canPageEarlier,
        canPageNewer: built.canPageNewer,
      })
    },

    onPageEarlier(this: WechatMiniprogram.Component.TrivialInstance) {
      if (!this.data.canPageEarlier) return
      const propWeeks = Number(this.properties.weeksCount || 0) || (this.properties.embedded ? 26 : 22)
      const step = Math.max(4, Math.floor(propWeeks * 0.75))
      const maxOffset = Math.max(0, 53 - propWeeks)
      this.recomputeGrid(Math.min(maxOffset, this.data.pageOffset + step))
    },

    onPageNewer(this: WechatMiniprogram.Component.TrivialInstance) {
      if (!this.data.canPageNewer) return
      const propWeeks = Number(this.properties.weeksCount || 0) || (this.properties.embedded ? 26 : 22)
      const step = Math.max(4, Math.floor(propWeeks * 0.75))
      this.recomputeGrid(Math.max(0, this.data.pageOffset - step))
    },

    onTapRoot(this: WechatMiniprogram.Component.TrivialInstance) {
      if (this.properties.readOnly) {
        this.triggerEvent('navigate')
      }
    },

    onTapCell(
      this: WechatMiniprogram.Component.TrivialInstance,
      e: WechatMiniprogram.BaseEvent,
    ) {
      if (this.properties.readOnly) return
      const day = e.currentTarget.dataset.day as string
      const count = Number(e.currentTarget.dataset.count || 0)
      if (!day || count <= 0) return
      this.triggerEvent('selectday', { day })
    },
  },
})
