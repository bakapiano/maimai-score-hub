/**
 * Static China official holiday / makeup workday calendar for 2027.
 * Vendored from https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/2027.json
 * Source paper: https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
 *
 * `true`  = official off day (use holiday_weekend schedule curve)
 * `false` = makeup workday on weekend (use weekday schedule curve)
 */
export const CN_HOLIDAYS_2027: Readonly<Record<string, boolean>> = {
  // 元旦
  '2027-01-01': true,
  '2027-01-02': true,
  '2027-01-03': true,
  // 春节
  '2027-01-31': false,
  '2027-02-05': true,
  '2027-02-06': true,
  '2027-02-07': true,
  '2027-02-08': true,
  '2027-02-09': true,
  '2027-02-10': true,
  '2027-02-11': true,
  '2027-02-12': true,
  '2027-02-13': true,
  '2027-02-14': false,
  // 清明节
  '2027-04-03': true,
  '2027-04-04': true,
  '2027-04-05': true,
  // 劳动节
  '2027-05-01': true,
  '2027-05-02': true,
  '2027-05-03': true,
  '2027-05-04': true,
  '2027-05-05': true,
  '2027-05-08': false,
  // 端午节
  '2027-06-09': true,
  // 中秋节
  '2027-09-15': true,
  // 国庆节
  '2027-09-26': false,
  '2027-10-01': true,
  '2027-10-02': true,
  '2027-10-03': true,
  '2027-10-04': true,
  '2027-10-05': true,
  '2027-10-06': true,
  '2027-10-07': true,
  '2027-10-09': false,
};
