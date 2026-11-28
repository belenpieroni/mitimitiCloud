import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { config } from './config';

export interface HealthDashboardProps {
  targetGroup: elbv2.ApplicationTargetGroup;
  service: ecs.FargateService;
  dbInstance: rds.DatabaseInstance;
  /** Alarmas de ObservabilityStack: van en la primera fila. */
  alarms: cloudwatch.IAlarm[];
}

/** Namespace de las métricas propias que salen de los logs del job. */
const CUSTOM_NAMESPACE = 'MitiMiti';

/** Nombre de la Lambda de recordatorios (el mismo que usa RemindersStack). */
const REMINDERS_FUNCTION = `${config.project}-reminders`;

/** Operación de Textract que usa el backend para leer tickets. */
const TEXTRACT_OPERATION = 'AnalyzeExpense';

/**
 * Dashboard "MitiMiti-Salud" (MT-28). Seis filas, de lo general a lo particular:
 *
 *  1. Estado de las alarmas
 *  2. API (ALB): tráfico, errores, latencia y tareas sanas
 *  3. ECS: CPU, memoria y tareas corriendo
 *  4. RDS: CPU, conexiones y almacenamiento libre
 *  5. Textract (AnalyzeExpense): tickets analizados, errores y tiempo de respuesta
 *  6. Notificaciones: Lambda de recordatorios y avisos enviados según sus logs
 *
 * Las métricas de Lambda y Textract se arman por nombre/dimensión para no crear exports
 * entre stacks (RemindersStack queda sin cambios).
 */
export class HealthDashboard extends Construct {
  public readonly dashboard: cloudwatch.Dashboard;

  constructor(scope: Construct, id: string, props: HealthDashboardProps) {
    super(scope, id);

    const oneMinute = cdk.Duration.minutes(1);
    const fiveMinutes = cdk.Duration.minutes(5);
    const oneHour = cdk.Duration.hours(1);
    const tg = props.targetGroup.metrics;

    // Métricas propias a partir de los logs del job (/mitimiti/job). Los filtros viven en
    // este stack; el log group se referencia por nombre.
    const jobLogs = logs.LogGroup.fromLogGroupName(this, 'JobLogs', config.jobLogGroupName);
    const recordatoriosEnviados = new logs.MetricFilter(this, 'RecordatoriosEnviadosFilter', {
      logGroup: jobLogs,
      // "[cron] Recordatorio de servicio enviado para: ..." y "... de gasto enviado para: ..."
      filterPattern: logs.FilterPattern.allTerms('Recordatorio', 'enviado para'),
      metricNamespace: CUSTOM_NAMESPACE,
      metricName: 'RecordatoriosEnviados',
      metricValue: '1',
    }).metric({ statistic: cloudwatch.Stats.SUM, period: oneHour, label: 'Recordatorios enviados' });

    const erroresPush = new logs.MetricFilter(this, 'ErroresPushFilter', {
      logGroup: jobLogs,
      // "[push] Error en receipt: ..." y "[push] Error enviando chunk: ..."
      filterPattern: logs.FilterPattern.allTerms('[push] Error'),
      metricNamespace: CUSTOM_NAMESPACE,
      metricName: 'ErroresPush',
      metricValue: '1',
    }).metric({ statistic: cloudwatch.Stats.SUM, period: oneHour, label: 'Errores de push' });

    const lambdaMetric = (metricName: string, statistic: string, label: string, period = oneHour) =>
      new cloudwatch.Metric({
        namespace: 'AWS/Lambda',
        metricName,
        dimensionsMap: { FunctionName: REMINDERS_FUNCTION },
        statistic,
        period,
        label,
      });

    const textractMetric = (metricName: string, statistic: string, label: string) =>
      new cloudwatch.Metric({
        namespace: 'AWS/Textract',
        metricName,
        dimensionsMap: { Operation: TEXTRACT_OPERATION },
        statistic,
        period: fiveMinutes,
        label,
      });

    const containerInsights = (metricName: string, label: string) =>
      new cloudwatch.Metric({
        namespace: 'ECS/ContainerInsights',
        metricName,
        dimensionsMap: { ClusterName: config.ecsClusterName, ServiceName: config.ecsServiceName },
        statistic: cloudwatch.Stats.AVERAGE,
        period: oneMinute,
        label,
      });

    const header = (markdown: string) => new cloudwatch.TextWidget({ markdown, width: 24, height: 1 });

    this.dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: 'MitiMiti-Salud',
      // Ventana por defecto pensada para la demo en vivo; se puede ampliar desde la consola.
      start: '-PT3H',
    });

    // Fila 1: estado de las alarmas.
    this.dashboard.addWidgets(
      new cloudwatch.AlarmStatusWidget({
        title: 'Alarmas',
        alarms: props.alarms,
        width: 24,
        height: 3,
      }),
    );

    // Fila 2: API.
    this.dashboard.addWidgets(header('### API (ALB)'));
    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Requests por minuto',
        left: [tg.requestCount({ period: oneMinute, statistic: cloudwatch.Stats.SUM, label: 'Requests' })],
        width: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Respuestas 4xx y 5xx del backend',
        left: [
          tg.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, {
            period: oneMinute,
            statistic: cloudwatch.Stats.SUM,
            label: '5xx',
            color: cloudwatch.Color.RED,
          }),
          tg.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_4XX_COUNT, {
            period: oneMinute,
            statistic: cloudwatch.Stats.SUM,
            label: '4xx',
            color: cloudwatch.Color.ORANGE,
          }),
        ],
        // Mismo umbral que la alarma mitimiti-api-5xx.
        leftAnnotations: [{ value: 5, label: 'Umbral alarma 5xx', color: cloudwatch.Color.RED }],
        width: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Latencia (segundos)',
        left: [
          tg.targetResponseTime({ period: fiveMinutes, statistic: cloudwatch.Stats.p(50), label: 'p50' }),
          tg.targetResponseTime({ period: fiveMinutes, statistic: cloudwatch.Stats.p(95), label: 'p95' }),
        ],
        leftAnnotations: [{ value: 5, label: 'Umbral alarma p95' }],
        width: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Tareas sanas y no sanas en el ALB',
        left: [
          tg.healthyHostCount({ period: oneMinute, statistic: cloudwatch.Stats.MINIMUM, label: 'Sanas' }),
          tg.unhealthyHostCount({ period: oneMinute, statistic: cloudwatch.Stats.MAXIMUM, label: 'No sanas' }),
        ],
        leftYAxis: { min: 0 },
        width: 6,
      }),
    );

    // Fila 3: ECS.
    this.dashboard.addWidgets(header('### Backend (ECS Fargate)'));
    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'CPU y memoria del servicio (%)',
        left: [
          props.service.metricCpuUtilization({ period: oneMinute, label: 'CPU' }),
          props.service.metricMemoryUtilization({ period: oneMinute, label: 'Memoria' }),
        ],
        leftYAxis: { min: 0, max: 100 },
        leftAnnotations: [{ value: 80, label: 'Umbral alarma CPU' }],
        width: 12,
      }),
      new cloudwatch.GraphWidget({
        title: 'Tareas corriendo vs deseadas',
        left: [
          containerInsights('RunningTaskCount', 'Corriendo'),
          containerInsights('DesiredTaskCount', 'Deseadas'),
        ],
        leftYAxis: { min: 0 },
        width: 12,
      }),
    );

    // Fila 4: RDS.
    this.dashboard.addWidgets(header('### Base de datos (RDS PostgreSQL)'));
    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'CPU (%)',
        left: [props.dbInstance.metricCPUUtilization({ period: fiveMinutes, label: 'CPU' })],
        leftYAxis: { min: 0, max: 100 },
        leftAnnotations: [{ value: 80, label: 'Umbral alarma' }],
        width: 8,
      }),
      new cloudwatch.GraphWidget({
        title: 'Conexiones abiertas',
        left: [props.dbInstance.metricDatabaseConnections({ period: fiveMinutes, label: 'Conexiones' })],
        leftYAxis: { min: 0 },
        width: 8,
      }),
      new cloudwatch.GraphWidget({
        title: 'Almacenamiento libre (GiB)',
        left: [
          new cloudwatch.MathExpression({
            expression: 'storage / 1073741824',
            usingMetrics: {
              storage: props.dbInstance.metricFreeStorageSpace({
                period: fiveMinutes,
                statistic: cloudwatch.Stats.MINIMUM,
              }),
            },
            label: 'Libre',
            period: fiveMinutes,
          }),
        ],
        leftYAxis: { min: 0 },
        leftAnnotations: [{ value: 2, label: 'Umbral alarma (2 GiB)' }],
        width: 8,
      }),
    );

    // Fila 5: Textract. Sin datos hasta que se analiza el primer ticket.
    this.dashboard.addWidgets(header(`### OCR de tickets (Textract ${TEXTRACT_OPERATION})`));
    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Tickets analizados y errores',
        left: [
          textractMetric('SuccessfulRequestCount', cloudwatch.Stats.SUM, 'Exitosos'),
          textractMetric('UserErrorCount', cloudwatch.Stats.SUM, 'Errores de cliente'),
          textractMetric('ServerErrorCount', cloudwatch.Stats.SUM, 'Errores de Textract'),
          textractMetric('ThrottledCount', cloudwatch.Stats.SUM, 'Limitados (throttling)'),
        ],
        leftYAxis: { min: 0 },
        width: 12,
      }),
      new cloudwatch.GraphWidget({
        title: 'Tiempo de respuesta de Textract (ms)',
        left: [textractMetric('ResponseTime', cloudwatch.Stats.AVERAGE, 'Promedio')],
        leftYAxis: { min: 0 },
        width: 12,
      }),
    );

    // Fila 6: notificaciones. El job corre cada 48 hs: conviene ampliar el rango a 1 semana.
    this.dashboard.addWidgets(header('### Notificaciones (Lambda de recordatorios, cada 48 hs)'));
    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Invocaciones y errores de la Lambda',
        left: [
          lambdaMetric('Invocations', cloudwatch.Stats.SUM, 'Invocaciones'),
          lambdaMetric('Errors', cloudwatch.Stats.SUM, 'Errores'),
        ],
        leftYAxis: { min: 0 },
        width: 8,
      }),
      new cloudwatch.GraphWidget({
        title: 'Duración de la Lambda (ms)',
        left: [
          lambdaMetric('Duration', cloudwatch.Stats.AVERAGE, 'Promedio'),
          lambdaMetric('Duration', cloudwatch.Stats.MAXIMUM, 'Máxima'),
        ],
        leftYAxis: { min: 0 },
        width: 8,
      }),
      new cloudwatch.GraphWidget({
        title: 'Recordatorios enviados y errores de push',
        left: [recordatoriosEnviados, erroresPush],
        leftYAxis: { min: 0 },
        width: 8,
      }),
    );

    new cdk.CfnOutput(cdk.Stack.of(this), 'DashboardUrl', {
      value: `https://${cdk.Stack.of(this).region}.console.aws.amazon.com/cloudwatch/home?region=${cdk.Stack.of(this).region}#dashboards/dashboard/MitiMiti-Salud`,
      description: 'Dashboard de salud de Miti Miti (MT-28)',
    });
  }
}
