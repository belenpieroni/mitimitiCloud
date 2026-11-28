# Infraestructura de Miti Miti (AWS CDK)

Toda la infraestructura de AWS está definida como código en TypeScript con AWS CDK v2.
Cada stack se despliega por separado y el estado queda en CloudFormation.

| Stack | Qué crea | Tarea |
|---|---|---|
| `VpcStack` | VPC en 2 AZs, subredes y security groups | TASK-12 |
| `SecretsStack` | Secreto `mitimiti/app` (JWT, Firebase) | TASK-13 |
| `RdsStack` | PostgreSQL 16 gestionado + secreto `mitimiti/db` | TASK-14 |
| `DbMigrationStack` | Lambda que aplica `schema.sql` en RDS | TASK-15 |
| `EcrStack` | Repositorio de imágenes `mitimiti-backend` | TASK-08 |
| `EcsStack` | Cluster ECS Fargate, Task Definition y servicio del backend | TASK-08 |
| `AlbStack` | ALB con health check en `/health` y CloudFront con HTTPS | TASK-09 |
| `S3Stack` | Bucket S3 privado para tickets y comprobantes | TASK-16 |
| `RemindersStack` | Lambda de recordatorios y regla de EventBridge que la invoca cada 48 hs | TASK-21, MT-32 |
| `GithubOidcStack` | Proveedor OIDC de GitHub y rol de deploy para el CD | TASK-11 |

## Requisitos

- Node.js 20 o superior
- AWS CLI v2 configurada (`aws configure` o `aws configure sso`)
- Una cuenta de AWS con permisos para CloudFormation, IAM, EC2, RDS, Lambda y Secrets Manager

Verificá con qué cuenta estás trabajando antes de desplegar:

```bash
aws sts get-caller-identity
```

## Primer uso

```bash
cd infra
npm install

# Una sola vez por cuenta y región: crea el bucket y los roles que usa CDK
npx cdk bootstrap

# Compila y genera las plantillas de CloudFormation en cdk.out/
npx cdk synth
```

La región por defecto es `us-east-1` (Textract no está en `sa-east-1`).
Para usar otra: `export CDK_DEFAULT_REGION=<region>` antes de correr cdk.

## Comandos útiles

| Comando | Para qué |
|---|---|
| `npx cdk ls` | Lista los stacks |
| `npx cdk synth` | Genera las plantillas sin desplegar |
| `npx cdk diff <Stack>` | Muestra qué cambiaría en AWS |
| `npx cdk deploy <Stack>` | Despliega un stack |
| `npx cdk destroy <Stack>` | Elimina un stack |
| `npm run build` | Chequeo de tipos con `tsc` |

## Red (VpcStack)

```text
                Internet
                    │
        ┌───────────┴───────────┐
        │  public  (AZ a, AZ b) │  ALB + NAT Gateway        sg-alb: 80/443 desde 0.0.0.0/0
        └───────────┬───────────┘
        ┌───────────┴───────────┐
        │  app     (AZ a, AZ b) │  ECS Fargate              sg-ecs: 3000 solo desde sg-alb
        └───────────┬───────────┘
        ┌───────────┴───────────┐
        │  data    (AZ a, AZ b) │  RDS PostgreSQL           sg-rds: 5432 solo desde sg-ecs
        └───────────────────────┘
```

- CIDR `10.0.0.0/16`, una subred `/24` por tipo y por AZ (6 en total).
- `app` es privada pero sale a Internet por el NAT: el backend necesita llegar a Expo Push,
  Firebase y ECR. `data` es aislada: no tiene ninguna ruta a Internet.
- Un solo NAT Gateway compartido para bajar costos del MVP. En producción real se usaría uno por AZ.
- Gateway endpoint de S3 (gratis): el tráfico a S3 no pasa por el NAT.

```bash
npx cdk deploy VpcStack
```

Los recursos quedan expuestos como propiedades del stack (`vpc`, `albSecurityGroup`,
`ecsSecurityGroup`, `rdsSecurityGroup`) para que los usen ECS y ALB desde `bin/mitimiti.ts`.

## Secretos (Secrets Manager)

En producción la API no usa archivos `.env`: lee todo de AWS Secrets Manager.

| Secreto | Contenido | Quién lo crea |
|---|---|---|
| `mitimiti/app` | `JWT_SECRET`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | `SecretsStack` |
| `mitimiti/db` | `username`, `password`, `host`, `port`, `dbname` | `RdsStack` (al crear la base) |

### 1. Crear el secreto de la app

```bash
npx cdk deploy SecretsStack
```

`JWT_SECRET` se genera solo (48 caracteres aleatorios). Las claves de Firebase quedan vacías.

### 2. Cargar las claves de Firebase

Armá un archivo **fuera del repo** (por ejemplo `/tmp/mitimiti-app.json`) con el JWT que ya
generó AWS y las claves de Firebase:

```bash
# Traer el valor actual para no perder el JWT_SECRET generado
aws secretsmanager get-secret-value --secret-id mitimiti/app \
  --query SecretString --output text > /tmp/mitimiti-app.json

# Editar /tmp/mitimiti-app.json y completar los FIREBASE_* ; después:
aws secretsmanager put-secret-value --secret-id mitimiti/app \
  --secret-string file:///tmp/mitimiti-app.json

rm /tmp/mitimiti-app.json
```

CDK no pisa estos valores en deploys posteriores.

### 3. Verificar

```bash
aws secretsmanager get-secret-value --secret-id mitimiti/app --query SecretString --output text
```

Devuelve el JSON con las 4 claves.

### Cómo los consume ECS

En la Task Definition (TASK-08) se inyectan como variables de entorno con
`ecs.Secret.fromSecretsManager(secret, 'CLAVE')`, así el código del backend sigue leyendo
`process.env.JWT_SECRET`, `process.env.DB_HOST`, etc. sin cambios.

> Nunca commitear valores reales en `.env.example`. Ese archivo solo lleva nombres de variables
> y valores de ejemplo.

## Base de datos (RdsStack)

| Parámetro | Valor |
|---|---|
| Motor | PostgreSQL 16 |
| Instancia | `db.t4g.micro` |
| Almacenamiento | 20 GB `gp3`, cifrado |
| Subredes | `data` (aisladas), sin acceso público |
| Security group | `sg-rds` (5432 solo desde `sg-ecs`) |
| Backups | Automáticos, retención de 1 día (máximo del plan gratuito de AWS) |
| Logs | `postgresql` exportado a CloudWatch |
| Al borrar el stack | Snapshot final (`RemovalPolicy.SNAPSHOT`) |
| Multi-AZ | No (costo del MVP). Se activa con `multiAz: true` |

```bash
npx cdk deploy RdsStack   # tarda ~10 minutos
```

Verificar que quedó `Available` y sin acceso público:

```bash
aws rds describe-db-instances --db-instance-identifier mitimiti-db \
  --query "DBInstances[0].[DBInstanceStatus,PubliclyAccessible,Endpoint.Address]"
```

Las credenciales quedan en el secreto `mitimiti/db`:

```bash
aws secretsmanager get-secret-value --secret-id mitimiti/db --query SecretString --output text
```

> RDS para PostgreSQL 16 exige conexiones SSL (`rds.force_ssl = 1`). El pool del backend
> tiene que conectarse con `ssl` habilitado (TASK-06).

## Migración del esquema (DbMigrationStack)

El esquema vive en `backend/src/migrations/schema.sql` (una sola fuente de verdad).
En local, el backend lo aplica al arrancar. En AWS **no**: con 2 o más réplicas en ECS
arrancando a la vez, todas intentarían crear las tablas al mismo tiempo.

En su lugar, una Lambda dentro de la VPC aplica el esquema una sola vez, dentro de una
transacción, y devuelve la lista de tablas.

```bash
npx cdk deploy DbMigrationStack

# Ejecución one-off (repetir solo cuando cambie schema.sql y se vuelva a desplegar el stack)
aws lambda invoke --function-name mitimiti-db-migration \
  --cli-binary-format raw-in-base64-out out.json && cat out.json
```

Respuesta esperada (equivalente a `psql -c "\dt"`, 17 tablas):

```json
{
  "ok": true,
  "tables": [
    "acuerdo_participantes",
    "invitation_tokens",
    "juntada_gastos",
    "juntada_pagos_deudas",
    "juntada_participantes",
    "juntada_subgrupos",
    "juntadas",
    "notificacion_recordatorios_enviados",
    "notificaciones_usuario",
    "perfiles",
    "usuario_device_tokens",
    "usuarios",
    "vivienda_acuerdos",
    "vivienda_gastos",
    "vivienda_miembros",
    "vivienda_servicios",
    "viviendas"
  ],
  "durationMs": 812
}
```

Los logs quedan en CloudWatch, en el log group `/mitimiti/db-migration`.

En ECS, la Task Definition tiene que definir `DB_RUN_MIGRATIONS=false` para que el backend
no ejecute `schema.sql` al arrancar.

## Backend en ECS Fargate (EcrStack + EcsStack)

| Parámetro | Valor |
|---|---|
| Cluster | `mitimiti-cluster` (Container Insights activado) |
| Servicio | `mitimiti-backend`, 2 réplicas en las subredes `app` (una por AZ) |
| Task Definition | `mitimiti-backend`, 256 CPU / 512 MB, x86_64 |
| Imagen | `mitimiti-backend:latest` en ECR (tag configurable con `-c imageTag=<tag>`) |
| Logs | CloudWatch, log group `/mitimiti/ecs/backend`, retención de 30 días |
| Deploys | Rolling update (50 % / 200 %) con circuit breaker y rollback automático |

> **Log group de la API (MT-27):** la API loguea en `/mitimiti/ecs/backend` y no en
> `/mitimiti/api`, como decía el criterio original. Se mantuvo el nombre existente porque
> renombrarlo obliga a CloudFormation a reemplazar el log group y borrar los logs. El job de
> recordatorios (Lambda) loguea en `/mitimiti/job`. Los dos tienen 30 días de retención.

Variables que recibe el contenedor:

| Variable | Origen |
|---|---|
| `NODE_ENV=production`, `PORT=3000`, `DB_RUN_MIGRATIONS=false`, `DB_SSL=true`, `UPLOADS_DIR=/tmp/uploads`, `REMINDERS_CRON_ENABLED=false` | Texto plano en la Task Definition |
| `JWT_SECRET`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | Secreto `mitimiti/app` |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Secreto `mitimiti/db` (claves `host`, `port`, `dbname`, `username`, `password`) |

Los secretos se resuelven cuando arranca cada tarea: no quedan en texto plano en la Task
Definition ni en la consola. Si se cambia un secreto, hay que forzar un deploy nuevo para
que las tareas lo tomen.

### Primer despliegue

La imagen tiene que estar en ECR antes de crear el servicio:

```bash
npx cdk deploy EcrStack

# Subir la primera imagen (después lo hace solo el pipeline de CD)
REPO=$(aws ecr describe-repositories --repository-names mitimiti-backend \
  --query "repositories[0].repositoryUri" --output text)
aws ecr get-login-password | docker login --username AWS --password-stdin ${REPO%%/*}
docker build --platform linux/amd64 -t $REPO:latest ../backend
docker push $REPO:latest

npx cdk deploy EcsStack
```

Verificar que las 2 tareas quedaron corriendo:

```bash
aws ecs describe-services --cluster mitimiti-cluster --services mitimiti-backend \
  --query "services[0].[status,runningCount,desiredCount]"
```

Ver logs en vivo: `aws logs tail /mitimiti/ecs/backend --follow`

## Entrada HTTPS (AlbStack)

```text
App Expo ──HTTPS──▶ CloudFront ──HTTP──▶ ALB (public) ──▶ tareas ECS (app) ──▶ RDS (data)
```

- **CloudFront** pone HTTPS con su certificado `*.cloudfront.net` (no hace falta dominio
  ni ACM). Caché desactivada: es una API, todo llega al backend con sus headers
  (`Authorization` incluido). HTTP redirige a HTTPS.
- **ALB** en las subredes públicas, listener en el puerto 80, target group de tipo IP.
- **Health check:** `GET /health` cada 15 s; 2 respuestas 200 seguidas para marcar la tarea
  sana y 2 fallas (503 o timeout de 5 s) para sacarla de rotación.
- Timeout de 60 s en ALB y CloudFront para que el OCR de tickets no corte.

`AlbStack` se despliega antes que `EcsStack`, porque el servicio se registra en su target group:

```bash
npx cdk deploy AlbStack EcsStack
```

La distribución de CloudFront tarda unos 5 minutos en propagarse. Después:

```bash
API=$(aws cloudformation describe-stacks --stack-name AlbStack \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
curl -i $API/health
# HTTP/2 200
# {"status":"ok","db":"connected"}
```

Para la app: `EXPO_PUBLIC_API_URL=<ApiUrl>/api`.

Ver qué réplicas están sanas:

```bash
TG=$(aws elbv2 describe-target-groups --names mitimiti-backend-tg \
  --query "TargetGroups[0].TargetGroupArn" --output text)
aws elbv2 describe-target-health --target-group-arn $TG \
  --query "TargetHealthDescriptions[].[Target.Id,TargetHealth.State]"
```

> Mejora posible: hoy el ALB también se puede llamar directo por HTTP con su DNS. Para
> forzar que todo pase por CloudFront se puede limitar `sg-alb` al prefix list
> `com.amazonaws.global.cloudfront.origin-facing`.

## Almacenamiento de tickets (S3Stack)

Bucket privado para guardar las fotos de tickets y comprobantes sin pasar por el backend:

- **Nombre:** `mitimiti-tickets-<account>` (aislado y único globalmente).
- **Block Public Access:** bloquea todo acceso público a nivel bucket y objetos.
- **Cifrado en reposo:** `S3_MANAGED` (AES-256).
- **Cifrado en tránsito:** `enforceSSL: true` rechaza conexiones HTTP sin TLS.
- **CORS:** permite peticiones directas `PUT` (subida vía URL prefirmada) y `GET` desde la app móvil.
- **Permisos mínimos:** exporta su ARN (`mitimiti-tickets-bucket-arn`) y en `bin/mitimiti.ts` otorga `grantReadWrite` únicamente al `taskRole` de ECS Fargate, inyectando `AWS_BUCKET_NAME` en el contenedor.

## Recordatorios programados (RemindersStack)

```text
EventBridge (cada 48 hs) ──▶ Lambda mitimiti-reminders (VPC, subredes app)
   lee mitimiti/db ──▶ ejecutarRecordatorios() ──▶ RDS + push de Expo (por el NAT) ──▶ termina
```

- La regla `mitimiti-reminders` usa `Schedule.rate(Duration.hours(48))` (en la consola figura
  como `rate(2 days)`). El intervalo se cambia en `remindersEveryHours` de `lib/config.ts`.
- La Lambda (`lambda/reminders/index.ts`) bundlea con esbuild la misma lógica que el backend
  (`backend/src/services/cronService.js` y `db.js`): no hay código duplicado. Por eso `cdk synth`
  necesita `npm ci` también en `backend/` (el CI lo hace en el job `infra`).
- **No depende de `EcsStack`**: solo usa la VPC, una regla de entrada en `sg-rds` (puerto 5432)
  y el secreto `mitimiti/db`, que es el único que puede leer. No tiene acceso a `mitimiti/app`,
  S3 ni Textract.
- Corre **una sola vez** por disparo. Las réplicas del servicio reciben
  `REMINDERS_CRON_ENABLED=false`, así que no corren el cron dentro de la API.
- Usa `DB_POOL_MAX=2` (las réplicas de ECS mantienen 15 conexiones cada una).
- Las fechas ("vence en 3 días", el "hoy" de los avisos ya enviados) se calculan en
  `America/Argentina/Buenos_Aires` de forma explícita, porque Lambda corre en UTC y `TZ` es una
  variable reservada.
- Si EventBridge no logra invocarla, reintenta 2 veces durante una hora. Si la invocación falla
  (secreto o base no disponibles), Lambda la reintenta 2 veces más.
- Los logs quedan en `/mitimiti/job`, con 30 días de retención.

Después del merge, el stack se despliega directamente (solo necesita `VpcStack` y `RdsStack`):

```bash
npx cdk deploy RemindersStack
```

Para probarlo sin esperar 48 hs, invocar la Lambda a mano:

```bash
aws lambda invoke --function-name mitimiti-reminders out.json && cat out.json
# {"ok":true,"durationMs":...}

aws logs tail /mitimiti/job --since 10m
# [reminders] Iniciando job de recordatorios ... [reminders] Job de recordatorios finalizado
```

En local, el mismo job se corre con `npm run job:reminders` desde `backend/`.

> En Windows, si `cdk synth` se queda sin memoria, se puede sintetizar sin el chequeo de tipos
> (lo cubre `npm run build`): `npx cdk synth --app "npx ts-node --transpile-only --prefer-ts-exts bin/mitimiti.ts"`.

## Deploy continuo (GithubOidcStack + `.github/workflows/deploy.yml`)

```text
merge a main ──▶ CI (tests, synth, docker build) ──✅──▶ CD:
   token OIDC de GitHub ──▶ STS: credenciales temporales del rol mitimiti-github-deploy
   docker build ──▶ push a ECR (:<sha> y :latest) ──▶ ecs update-service --force-new-deployment
   ──▶ espera a que las réplicas nuevas pasen el health check
```

- En GitHub **no hay access keys de AWS**. El rol solo lo puede asumir un workflow del repo
  `belenpieroni/mitimitiCloud` corriendo sobre `main` (ni forks ni otras ramas).
- El repo usa el **formato inmutable** del claim `sub` del token OIDC, que incluye los IDs
  numéricos del dueño y del repo. La condición de confianza del rol exige exactamente:
  `repo:belenpieroni@178622652/mitimitiCloud@1348973155:ref:refs/heads/main`.
  Si el workflow falla con `Not authorized to perform sts:AssumeRoleWithWebIdentity`, comparar
  con el `sub` real (CloudTrail, evento `AssumeRoleWithWebIdentity`) y con
  `gh api repos/belenpieroni/mitimitiCloud/actions/oidc/customization/sub`. Los IDs están en
  `githubOwnerId` y `githubRepoId` de `lib/config.ts`.
- El rol solo puede subir imágenes a `mitimiti-backend` y redeployar el servicio `mitimiti-backend`.
- El CD solo corre si el CI de ese commit pasó. Si la versión nueva no levanta, el circuit
  breaker de ECS vuelve a la anterior y el job queda en rojo.

### Configuración (una sola vez)

```bash
npx cdk deploy GithubOidcStack
# Si la cuenta ya tenía el proveedor OIDC de GitHub, el deploy falla con "already exists":
# npx cdk deploy GithubOidcStack -c githubOidcProviderArn=arn:aws:iam::<cuenta>:oidc-provider/token.actions.githubusercontent.com
```

Copiar el output `DeployRoleArn` en GitHub: **Settings → Secrets and variables → Actions →
Variables → New repository variable**, nombre `AWS_DEPLOY_ROLE_ARN`. (Es un ARN, no un
secreto; va como variable.)

### Primera imagen

Antes de que exista `EcsStack`, se puede correr el workflow a mano (**Actions → CD - Deploy a
ECS → Run workflow**): construye y sube la imagen a ECR y avisa que el servicio todavía no
existe. Después, `npx cdk deploy AlbStack EcsStack`.

### Saber qué versión está desplegada

```bash
aws ecr describe-images --repository-name mitimiti-backend \
  --query "sort_by(imageDetails,&imagePushedAt)[-1].imageTags"
# ["latest", "<sha del commit>"]
```

### Para el resto del equipo

`EcsStack` expone `cluster`, `taskDefinition`, `service`, `taskRole` y `logGroup`:

- **S3 y Textract (TASK-04, 05, 16):** ya configurado en `bin/mitimiti.ts`: permisos `grantReadWrite` sobre el bucket de tickets, permiso `textract:AnalyzeExpense` en `compute.taskRole` y variable `AWS_BUCKET_NAME` inyectada en el contenedor.
- **Recordatorios cada 48 hs (TASK-03, TASK-21 y MT-32):** ya configurado en `RemindersStack`:
  EventBridge invoca la Lambda `mitimiti-reminders` (no usa la `taskDefinition`), y el
  servicio recibe `REMINDERS_CRON_ENABLED=false` para no duplicar avisos.
- **Dashboard y alarmas (Persona 5):** usar `compute.service` (métricas de CPU y memoria),
  `edge.loadBalancer` y `edge.targetGroup` (5XX, latencia, `HealthyHostCount`) y el log
  group `/mitimiti/ecs/backend`, que ya tiene 30 días de retención.
- **Pool con SSL (TASK-06):** el backend ya conecta con `ssl: { rejectUnauthorized: false }` y `max: 15` cuando recibe `DB_SSL=true`. Sin SSL, RDS rechaza la conexión y `/health` responde 503.

### Orden completo de despliegue

```bash
npx cdk deploy VpcStack SecretsStack RdsStack DbMigrationStack S3Stack
aws lambda invoke --function-name mitimiti-db-migration out.json && cat out.json

npx cdk deploy EcrStack GithubOidcStack
# Cargar AWS_DEPLOY_ROLE_ARN en GitHub y correr a mano el workflow de CD (sube la primera imagen)

npx cdk deploy AlbStack EcsStack
curl -i https://<ApiUrl>/health

npx cdk deploy RemindersStack
npx cdk deploy ObservabilityStack -c "alarmEmail=<mail1>,<mail2>"
# Cada destinatario confirma su suscripción desde el mail "AWS Notification - Subscription Confirmation"
```

## Alarmas (ObservabilityStack)

> **Importante: desplegar siempre con los mails del equipo.** Sin ellos, el topic se crea sin
> suscriptores y las alarmas cambian de estado sin avisarle a nadie.
>
> Se pasan uno o varios mails separados por coma (se ignoran espacios y entradas vacías);
> se crea una suscripción por cada uno.
>
> ```bash
> # Opción 1: contexto de CDK (bash o PowerShell)
> npx cdk deploy ObservabilityStack -c "alarmEmail=<mail1>,<mail2>"
>
> # Opción 2: variable de entorno (bash)
> ALARM_EMAIL="<mail1>,<mail2>" npx cdk deploy ObservabilityStack
> ```
>
> En PowerShell el valor de `-c` va **entre comillas**: sin ellas, PowerShell interpreta la
> coma como separador de arreglo y CDK recibe los mails partidos.
>
> Después del deploy, cada destinatario tiene que abrir el mail "AWS Notification - Subscription
> Confirmation" y confirmar su suscripción. Hasta entonces SNS no le manda ninguna alerta.

Siete alarmas de CloudWatch que mandan un mail al topic `mitimiti-alarmas` al entrar en
ALARM y al volver a OK. Quedan expuestas en `observability.alarms` para el dashboard.

| Alarma | Métrica | Condición | Por qué |
|---|---|---|---|
| `mitimiti-api-5xx` | `HTTPCode_Target_5XX_Count` (Sum) | ≥ 5 en 1 min | Errores del backend. Se dispara en vivo con `GET /api/debug/error-500` |
| `mitimiti-api-latencia-p95` | `TargetResponseTime` (p95) | > 5 s, 3 períodos de 5 min | Lentitud sostenida. El OCR puede tardar hasta 60 s, así que un ticket solo no la dispara |
| `mitimiti-api-sin-hosts-sanos` | `HealthyHostCount` (Minimum) | < 1, 2 períodos de 1 min | API caída. No es < 2 porque el rolling update al 50 % deja una réplica en cada deploy |
| `mitimiti-ecs-cpu-alta` | `CPUUtilization` de ECS (Average) | > 80 %, 3 períodos de 5 min | Saturación sostenida, no picos aislados |
| `mitimiti-rds-cpu-alta` | `CPUUtilization` de RDS (Average) | > 80 %, 3 períodos de 5 min | Idem; la t4g.micro tiene CPU por ráfagas |
| `mitimiti-rds-poco-almacenamiento` | `FreeStorageSpace` (Minimum) | < 2 GiB | 10 % de los 20 GB, sin autoescalado de almacenamiento |
| `mitimiti-reminders-errores` | `Errors` de la Lambda `mitimiti-reminders` (Sum) | ≥ 1 en 5 min | El job de recordatorios falló (excepción, timeout o crash). Las líneas `ERROR` de stderr, como el aviso de deprecación de `punycode`, no cuentan |

Sin tráfico, las alarmas de métricas de tráfico y de CPU quedan en OK (`notBreaching`), igual que la del job entre corridas.
La de hosts sanos trata la falta de datos como falla (`breaching`).

Los mails del equipo no están en el código, ni en `cdk.json`, ni en este README: se pasan con
`-c "alarmEmail=<mail1>,<mail2>"` o con la variable `ALARM_EMAIL`. Sin ese dato, el topic se crea
sin suscripción y `cdk synth` muestra un warning (así CI sigue funcionando). SNS no le manda
alertas a nadie hasta que confirme su suscripción desde el link que llega al mail.

> **Ojo al redesplegar:** `ObservabilityStack` hay que desplegarlo **siempre con la lista completa de
> mails**. Si se despliega sin `alarmEmail` (o con menos mails), CloudFormation borra las
> suscripciones que falten y cada persona tiene que volver a confirmar. Antes de desplegar,
> el `cdk diff` no tiene que mostrar `[-] AWS::SNS::Subscription`.

Ver el estado de las alarmas:

```bash
aws cloudwatch describe-alarms --alarm-name-prefix mitimiti- \
  --query "MetricAlarms[].[AlarmName,StateValue]" --output table
```

## Dashboard de salud (MitiMiti-Salud)

Lo crea `ObservabilityStack` (`lib/health-dashboard.ts`), así que se despliega junto con las alarmas.
La URL sale en el output `DashboardUrl`. Por defecto muestra las últimas 3 horas.

| Fila | Qué muestra | Fuente |
|---|---|---|
| 1. Alarmas | Estado de las 7 alarmas | `ObservabilityStack.alarms` |
| 2. API (ALB) | Requests por minuto, 4xx y 5xx, latencia p50 y p95, tareas sanas y no sanas | `AWS/ApplicationELB` del target group |
| 3. Backend (ECS) | CPU y memoria del servicio, tareas corriendo contra deseadas | `AWS/ECS` y `ECS/ContainerInsights` |
| 4. Base de datos (RDS) | CPU, conexiones abiertas, almacenamiento libre en GiB | `AWS/RDS` |
| 5. OCR (Textract) | Tickets analizados, errores, throttling y tiempo de respuesta | `AWS/Textract`, `Operation=AnalyzeExpense` |
| 6. Notificaciones | Invocaciones, errores y duración de la Lambda; recordatorios enviados y errores de push | `AWS/Lambda` (`mitimiti-reminders`) y métricas propias `MitiMiti` |

Los gráficos de 5xx, latencia, CPU y almacenamiento tienen una línea horizontal con el umbral
de la alarma correspondiente.

Las métricas propias salen de dos filtros de métricas sobre `/mitimiti/job`:

| Métrica (`MitiMiti`) | Patrón | Líneas que cuenta |
|---|---|---|
| `RecordatoriosEnviados` | `"Recordatorio" "enviado para"` | `[cron] Recordatorio de servicio enviado para: ...` y `[cron] Recordatorio de gasto enviado para: ...` |
| `ErroresPush` | `"[push] Error"` | `[push] Error en receipt: ...` y `[push] Error enviando chunk: ...` |

Notas:

- La fila de Textract queda vacía hasta que se analiza el primer ticket en AWS: la métrica no
  existe hasta entonces.
- El job corre cada 48 hs: para ver la fila de notificaciones conviene ampliar el rango a 1 semana.
- Las métricas de la Lambda, de Textract y los filtros se arman por nombre, así que el dashboard
  no crea exports en `RemindersStack` ni hace falta redesplegarlo.
