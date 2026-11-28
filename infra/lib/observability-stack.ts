import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { config } from './config';
import { HealthDashboard } from './health-dashboard';

export interface ObservabilityStackProps extends cdk.StackProps {
  /** Target group del backend (AlbStack): 5xx, latencia y hosts sanos. */
  targetGroup: elbv2.ApplicationTargetGroup;
  /** Servicio de ECS (EcsStack): CPU de las tareas. */
  service: ecs.FargateService;
  /** Instancia de PostgreSQL (RdsStack): CPU y almacenamiento libre. */
  dbInstance: rds.DatabaseInstance;
}

/**
 * Alarmas de CloudWatch y alertas por email (SNS).
 *
 * Los mails del equipo no van en el código: se pasan con `-c alarmEmail=<mail1>,<mail2>` o con
 * la variable ALARM_EMAIL (uno o varios, separados por coma). Si no viene ninguno, el topic
 * se crea sin suscripción y el synth avisa, así CI puede seguir corriendo `cdk synth`.
 *
 * Las siete alarmas quedan en `alarms` y encabezan el dashboard MitiMiti-Salud (MT-28).
 */
export class ObservabilityStack extends cdk.Stack {
  public readonly topic: sns.Topic;
  public readonly alarms: cloudwatch.Alarm[];
  public readonly dashboard: cloudwatch.Dashboard;

  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);

    this.topic = new sns.Topic(this, 'AlarmTopic', {
      topicName: `${config.project}-alarmas`,
      displayName: 'Alarmas de Miti Miti',
    });

    // Uno o varios mails separados por coma; se ignoran espacios, entradas vacías y repetidos
    // (un mail repetido crearía dos constructs con el mismo id).
    const rawEmails: string = this.node.tryGetContext('alarmEmail') ?? process.env.ALARM_EMAIL ?? '';
    const alarmEmails = [
      ...new Set(
        String(rawEmails)
          .split(',')
          .map((mail) => mail.trim())
          .filter((mail) => mail.length > 0),
      ),
    ];
    if (alarmEmails.length > 0) {
      for (const mail of alarmEmails) {
        this.topic.addSubscription(new subscriptions.EmailSubscription(mail));
      }
    } else {
      cdk.Annotations.of(this).addWarningV2(
        'mitimiti:sinAlarmEmail',
        'Sin alarmEmail: el topic de alarmas se crea sin suscripción. Usar -c alarmEmail=<mail> o ALARM_EMAIL.',
      );
    }

    const tgMetrics = props.targetGroup.metrics;

    this.alarms = [
      // Se puede disparar en vivo con GET /api/debug/error-500 (5 llamadas en un minuto).
      new cloudwatch.Alarm(this, 'Api5xxAlarm', {
        alarmName: `${config.project}-api-5xx`,
        alarmDescription: 'La API respondió 5 o más errores 5xx en 1 minuto',
        metric: tgMetrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, {
          period: cdk.Duration.minutes(1),
          statistic: cloudwatch.Stats.SUM,
        }),
        threshold: 5,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        // Sin requests no hay errores.
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),

      // El OCR de tickets puede tardar hasta 60 s: un solo análisis no alcanza para
      // disparar la alarma, hace falta lentitud sostenida durante 15 minutos.
      new cloudwatch.Alarm(this, 'ApiLatencyAlarm', {
        alarmName: `${config.project}-api-latencia-p95`,
        alarmDescription: 'La latencia p95 de la API superó 5 s durante 15 minutos seguidos',
        metric: tgMetrics.targetResponseTime({
          period: cdk.Duration.minutes(5),
          statistic: cloudwatch.Stats.p(95),
        }),
        threshold: 5,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),

      // < 1 y no < 2: el rolling update al 50 % deja una sola réplica sana en cada deploy.
      new cloudwatch.Alarm(this, 'ApiHealthyHostsAlarm', {
        alarmName: `${config.project}-api-sin-hosts-sanos`,
        alarmDescription: 'El ALB no tiene ninguna tarea sana durante 2 minutos',
        metric: tgMetrics.healthyHostCount({
          period: cdk.Duration.minutes(1),
          statistic: cloudwatch.Stats.MINIMUM,
        }),
        threshold: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        evaluationPeriods: 2,
        datapointsToAlarm: 2,
        // Sin datos del ALB no se puede asumir que hay tareas sanas.
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      }),

      new cloudwatch.Alarm(this, 'EcsCpuAlarm', {
        alarmName: `${config.project}-ecs-cpu-alta`,
        alarmDescription: 'La CPU promedio del servicio de ECS superó 80 % durante 15 minutos',
        metric: props.service.metricCpuUtilization({
          period: cdk.Duration.minutes(5),
          statistic: cloudwatch.Stats.AVERAGE,
        }),
        threshold: 80,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),

      new cloudwatch.Alarm(this, 'RdsCpuAlarm', {
        alarmName: `${config.project}-rds-cpu-alta`,
        alarmDescription: 'La CPU de RDS superó 80 % durante 15 minutos',
        metric: props.dbInstance.metricCPUUtilization({
          period: cdk.Duration.minutes(5),
          statistic: cloudwatch.Stats.AVERAGE,
        }),
        threshold: 80,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),

      // 2 GiB = 10 % de los 20 GB asignados (sin autoescalado de almacenamiento).
      new cloudwatch.Alarm(this, 'RdsStorageAlarm', {
        alarmName: `${config.project}-rds-poco-almacenamiento`,
        alarmDescription: 'RDS tiene menos de 2 GiB de almacenamiento libre',
        metric: props.dbInstance.metricFreeStorageSpace({
          period: cdk.Duration.minutes(15),
          statistic: cloudwatch.Stats.MINIMUM,
        }),
        threshold: 2 * 1024 ** 3,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),

      // Solo cuenta invocaciones fallidas (excepción del handler, timeout o crash del runtime).
      // Las líneas que Lambda marca como ERROR por salir por stderr, como el aviso de
      // deprecación de punycode, no suman. La métrica se arma por nombre (mismo nombre que en
      // RemindersStack) para no crear un export entre stacks ni tener que redesplegar ese stack.
      new cloudwatch.Alarm(this, 'RemindersErrorsAlarm', {
        alarmName: `${config.project}-reminders-errores`,
        alarmDescription: 'La Lambda de recordatorios falló al menos una vez en 5 minutos',
        metric: new cloudwatch.Metric({
          namespace: 'AWS/Lambda',
          metricName: 'Errors',
          dimensionsMap: { FunctionName: `${config.project}-reminders` },
          period: cdk.Duration.minutes(5),
          statistic: cloudwatch.Stats.SUM,
        }),
        threshold: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        // Corre cada 48 hs: entre corridas no hay datos y eso no es una falla.
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    ];

    // Mail al entrar en ALARM y al volver a OK.
    const action = new cwActions.SnsAction(this.topic);
    for (const alarm of this.alarms) {
      alarm.addAlarmAction(action);
      alarm.addOkAction(action);
    }

    // Dashboard de salud (MT-28).
    this.dashboard = new HealthDashboard(this, 'HealthDashboard', {
      targetGroup: props.targetGroup,
      service: props.service,
      dbInstance: props.dbInstance,
      alarms: this.alarms,
    }).dashboard;

    new cdk.CfnOutput(this, 'AlarmTopicArn', { value: this.topic.topicArn });
  }
}
