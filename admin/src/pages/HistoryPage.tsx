import { Button, Card, Space, Tag, Typography } from "antd";
import {
  BugOutlined,
  CompassOutlined,
  DashboardOutlined,
  ExportOutlined,
  LineChartOutlined,
} from "@ant-design/icons";
import type { ReactNode } from "react";

import { PageHeader } from "../components/PageHeader";

const { Paragraph, Text } = Typography;

type GrafanaLinkCard = {
  key: string;
  title: string;
  tag: string;
  tagColor: string;
  href: string;
  actionLabel: string;
  description: string;
  icon: ReactNode;
};

const GRAFANA_DASHBOARDS: GrafanaLinkCard[] = [
  {
    key: "product-growth",
    title: "产品增长与留存",
    tag: "VictoriaMetrics",
    tagColor: "blue",
    href: "/grafana/d/msh-product-growth",
    actionLabel: "打开看板",
    description:
      "查看 DAU / WAU / MAU、用户粘性、页面 PV/UV、PWA 与浏览器占比，以及登录、绑码、同步和查分器导出转化漏斗。",
    icon: <LineChartOutlined />,
  },
  {
    key: "e2e-ux-errors",
    title: "端到端体验与错误",
    tag: "VM + VictoriaLogs",
    tagColor: "volcano",
    href: "/grafana/d/msh-e2e-ux-errors",
    actionLabel: "打开看板",
    description:
      "查看前端 RUM（LCP / FCP / TTFB / INP）、用户态 API 延迟、任务分阶段耗时、JS / 网络错误趋势与实时错误日志流。",
    icon: <BugOutlined />,
  },
  {
    key: "infra-fleet",
    title: "基础设施与机群健康",
    tag: "VM + Node Exporter",
    tagColor: "green",
    href: "/grafana/d/msh-infra-fleet",
    actionLabel: "打开看板",
    description:
      "查看 SDGB Go + NATS Worker 在线与熔断状态、DXNet Bot 可用性与 567 速率、Server 5 主机资源和 Node.js 事件循环延迟。",
    icon: <DashboardOutlined />,
  },
  {
    key: "explore",
    title: "Grafana Explore（日志与指标检索）",
    tag: "LogsQL / PromQL",
    tagColor: "purple",
    href: "/grafana/explore",
    actionLabel: "打开 Explore",
    description:
      "按 traceId、jobId、friendCode 或 errorName 检索 VictoriaLogs 结构化日志，或编写 PromQL 临时排查指标异常。",
    icon: <CompassOutlined />,
  },
];

export default function HistoryPage() {
  return (
    <div className="page-stack">
      <PageHeader
        title="历史分析"
        description="历史指标、产品增长与日志分析已迁移至 VictoriaMetrics + VictoriaLogs + Grafana。"
        extra={
          <Button
            type="primary"
            icon={<ExportOutlined />}
            href="/grafana/"
            target="_blank"
            rel="noopener noreferrer"
          >
            打开 Grafana
          </Button>
        }
      />

      <div className="panel-grid-2">
        {GRAFANA_DASHBOARDS.map((item) => (
          <Card
            key={item.key}
            className="admin-card"
            title={
              <Space size={8}>
                {item.icon}
                <span>{item.title}</span>
              </Space>
            }
            extra={<Tag color={item.tagColor}>{item.tag}</Tag>}
          >
            <Paragraph type="secondary" style={{ minHeight: 44 }}>
              {item.description}
            </Paragraph>
            <Space
              style={{ width: "100%", justifyContent: "space-between" }}
              wrap
            >
              <Text type="secondary" className="cell-monospace">
                {item.href}
              </Text>
              <Button
                type="primary"
                ghost
                icon={<ExportOutlined />}
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
              >
                {item.actionLabel}
              </Button>
            </Space>
          </Card>
        ))}
      </div>
    </div>
  );
}
