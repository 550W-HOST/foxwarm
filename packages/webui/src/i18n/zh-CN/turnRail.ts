import type en from '../en/turnRail'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'turnRail.show': '显示轮次滚动条',
  'turnRail.label': '轮次',
  'turnRail.position': '{n} / {total}',
  'turnRail.incoming': '来自其他会话',
  'turnRail.mark': '第 {n} 轮（共 {total} 轮）：{preview}',
  'turnRail.markIncoming': '第 {n} 轮（共 {total} 轮），来自其他会话：{preview}',
  'turnRail.markUnnumbered': '轮次：{preview}',
  'turnRail.markIncomingUnnumbered': '来自其他会话的轮次：{preview}',
  'turnRail.earlier': '更早的 {formatted} 轮',
  'turnRail.later': '之后的 {formatted} 轮',
  'turnRail.showAll': '显示全部轮次',
  'turnRail.range.nearby': '附近轮次',
  'turnRail.range.all': '全部轮次',
}

export default zh
