# Miti Miti

## Backend con Docker

Levantá backend y front juntos con el launcher que calcula la IP local automáticamente:

```bash
bash scripts/dev.sh
```

El script ahora tambien:

- crea `.env` automaticamente desde `.env.example` si no existe
- genera `.env.local` con `EXPO_PUBLIC_API_URL` dinamica para tu red local
- copia `EXPO_PUBLIC_EAS_PROJECT_ID` desde `.env` a `.env.local` si esta configurado

Si estas parado dentro de `backend/`, tambien podes usar:

```bash
bash scripts/dev.sh
```

Si querés levantar solo la API:

```bash
docker compose up --build backend
```

La API queda disponible en `http://localhost:3000`.

## Expo

La app de front también puede levantarse sola desde la raíz del proyecto con:

```bash
npm install
npm run start:tunnel
```

Opcionalmente podés usar `npm run android`, `npm run ios` o `npm run web`.

Cuando usás `scripts/dev.sh`, la variable `EXPO_PUBLIC_API_URL` se completa sola con tu IP local, así la app puede hablar con el backend sin tocar nada a mano.
Expo usa el puerto `8083` por defecto para evitar conflictos con instalaciones locales; podés cambiarlo con `EXPO_PORT` en `.env`.

### Docker front

El servicio `front` usa un volumen Docker para `/app/node_modules`, de modo que las dependencias no se mezclan con el volumen del código fuente.

Al iniciar el contenedor, si el volumen `node_modules` está vacío o no contiene paquetes clave como `expo-document-picker`, el entrypoint instala las dependencias automáticamente.

Si cambiás dependencias o querés forzar una instalación limpia, ejecutá:

```bash
docker compose down -v
bash scripts/dev.sh
```
Si abrís Expo Go, usá el QR o el link `exp://...exp.direct` que imprime el terminal del front.

Si ves el prompt:

```text
It is recommended to log in with your Expo account before proceeding.
```

es porque `expo start --tunnel` se está ejecutando sin sesión de Expo en el contenedor. Podés:

- elegir `Proceed anonymously` y continuar
- o configurar `EXPO_TOKEN` en `.env` para evitar el prompt en cada arranque

### Notificaciones en Android

Expo Go para Android no incluye el módulo completo de `expo-notifications` para notificaciones push. Esto significa que:

- el app no debe romperse; la lógica mostrará un aviso claro y omitirá el registro de token en Expo Go Android.
- para probar notificaciones push reales en Android necesitás un development build o cliente compatible.

La forma recomendada es:

```bash
# en un proyecto Expo con EAS configurado
npx eas build --profile development --platform android
```

O si preferís usar un cliente local:

```bash
expo prebuild
expo run:android
```

En iOS, Expo Go tiene mejor soporte para `expo-notifications`, pero para el despliegue real igualmente se recomienda un build nativo.

## Base de datos PostgreSQL

El backend usa PostgreSQL 16. Las tablas se crean automáticamente al iniciar el contenedor (`schema.sql`).

**Primera vez (migración de datos desde db.json):**

```bash
# 1. Levantá el stack
bash scripts/dev.sh

# 2. En otra terminal, ejecutá el seed para migrar el db.json existente
docker compose exec backend npm run seed
```

El seed es idempotente (`ON CONFLICT DO NOTHING`), podés correrlo varias veces sin problema.

Las imágenes de tickets OCR se guardan en el volumen Docker `uploads` y la URL se persiste en la columna `imagen_url` de `vivienda_gastos`.

## Tests de integración del backend

Los tests usan Jest + Supertest: importan la app sin levantar el servidor y le pegan contra un PostgreSQL real.

```bash
# 1. Levantá solo la base (queda en el puerto 5433)
docker compose up -d db

# 2. Corré la suite
cd backend
npm install
npm run test:integration
```

- En local los tests usan una base aparte, `mitimiti_test`, que se crea sola y no toca los datos de desarrollo.
- Antes de la suite se aplica `schema.sql` automáticamente.
- En CI corren en cada push con `npm test`, contra el servicio `postgres` del workflow.
- Se puede apuntar a otra base con las variables `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` y `DB_PASSWORD`.

## Demo de observabilidad

`GET /api/debug/error-500` responde 500 a propósito para mostrar los logs y la alarma de 5xx.
Solo funciona si el backend tiene `DEBUG_ERROR_TOKEN` y el request manda ese valor en el header
`x-debug-token`. Si falta la variable o el token no coincide, responde 404 como cualquier ruta inexistente.

En AWS el token lo genera CDK en el secreto `mitimiti/debug` y ECS lo inyecta en la tarea:

```bash
TOKEN=$(aws secretsmanager get-secret-value --secret-id mitimiti/debug \
  --query SecretString --output text | jq -r .DEBUG_ERROR_TOKEN)
API=$(aws cloudformation describe-stacks --stack-name AlbStack \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
```

Disparar errores para la alarma de 5xx (cada request lleva un `x-request-id` conocido):

```bash
for i in $(seq 1 20); do
  curl -s -o /dev/null -w "%{http_code} " \
    -H "x-debug-token: $TOKEN" -H "x-request-id: demo-500-$i" \
    "$API/api/debug/error-500"
  sleep 2
done
```

Buscar un request en CloudWatch Logs Insights, sobre el log group `/mitimiti/ecs/backend`:

```text
fields @timestamp, level, msg, err, route, statusCode
| filter requestId = "demo-500-1"
| sort @timestamp asc
```

Aparecen dos eventos: `Unhandled error` con `err: "[debug] Error 500 simulado"` (del errorHandler)
y `Request failed` con `statusCode: 500` (del logger de requests).

En local: definí `DEBUG_ERROR_TOKEN` en `.env` antes de `docker compose up` y usá `http://localhost:3000`.

## Estado del despliegue en AWS (28/11/2026)

| Tarea | Avance | Estado | Qué falta |
|---|---|---|---|
| Deploy de la app | 100 % | Todos los stacks desplegados desde `main`. El CD con OIDC despliega en cada merge sin cortar el servicio | Nada |
| MT-32 Lambda de recordatorios | 100 % | EventBridge invoca `mitimiti-reminders` cada 48 hs | Nada |
| MT-27 Log groups | 100 % | `/mitimiti/ecs/backend` y `/mitimiti/job`, con 30 días de retención | Nada |
| MT-30 Endpoint de error 500 | 100 % | Desplegado y probado: 404 sin token, 500 con token, requestId visible en Logs Insights | Nada |
| MT-29 Alarmas y SNS | 95 % | 7 alarmas en OK. Prueba de 5xx completa: pasó a ALARM, llegó el mail y volvió a OK | Que todos los integrantes confirmen su suscripción al topic |
| MT-28 Dashboard `MitiMiti-Salud` | 100 % | Desplegado, con datos en alarmas, API, ECS y RDS | Datos de Textract y de envíos de recordatorios, que se generan en el ensayo |

### Qué está desplegado (us-east-1)

- `VpcStack`, `SecretsStack`, `RdsStack`, `DbMigrationStack`, `S3Stack` y `EcrStack`.
- `AlbStack` y `EcsStack`: API en https://d9829919n2bjv.cloudfront.net, con 2 tareas.
- `GithubOidcStack` (CD), `RemindersStack` (Lambda) y `ObservabilityStack` (alarmas, SNS y dashboard).
- Dashboard: https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#dashboards/dashboard/MitiMiti-Salud

Detalle de cada stack, orden de despliegue y cómo pasar los mails de las alarmas: [infra/README.md](infra/README.md).

### Pendientes

1. Que cada integrante confirme la suscripción de SNS desde el mail "AWS Notification - Subscription Confirmation".
2. Escanear un ticket desde la app contra la API de AWS, para que aparezca la fila de Textract del dashboard.
3. Para ver envíos de recordatorios: cargar un vencimiento cercano o un gasto pendiente y ejecutar el job
   con `aws lambda invoke --function-name mitimiti-reminders out.json` (puede mandar notificaciones reales).
4. Verificar que `cdk synth` tome la variable de entorno `ALARM_EMAIL` (no tiene que aparecer el warning
   `mitimiti:sinAlarmEmail`).

### Comandos para la demo (PowerShell)

```powershell
# Error 500 controlado y alarma de 5xx (pasa a ALARM en unos 3 minutos)
$TOKEN = (aws secretsmanager get-secret-value --secret-id mitimiti/debug --query SecretString --output text | ConvertFrom-Json).DEBUG_ERROR_TOKEN
1..8 | % { curl.exe -s -o NUL -w "%{http_code} " -H "x-debug-token: $TOKEN" https://d9829919n2bjv.cloudfront.net/api/debug/error-500 }

# Estado de las alarmas
aws cloudwatch describe-alarms --alarm-name-prefix mitimiti- --query "MetricAlarms[].[AlarmName,StateValue]" --output table
```

Logs Insights sobre `/mitimiti/ecs/backend`:

```text
fields @timestamp, level, msg, err, route, statusCode
| filter err = "[debug] Error 500 simulado"
| sort @timestamp desc
```

## Flujo Completo

1. Levantá ambos servicios:

```bash
bash scripts/dev.sh
```

2. Si es la primera vez, migrá los datos del `db.json` en otra terminal:

```bash
docker compose exec backend npm run seed
```

3. Si preferís correrlo manualmente:

```bash
npm install
docker compose up --build backend
npm run start:tunnel
```

Si alguna vez necesitás forzar una URL distinta, definí `EXPO_PUBLIC_API_URL`.

## Variables de Entorno

1. Copiá `.env.example` a `.env`:

```bash
cp .env.example .env
```

2. Editá `.env` con tus valores locales si es necesario. **Nunca commitees `.env` con credenciales**.

Si querés evitar el prompt de login de Expo al levantar Docker, agregá tambien:

```bash
EXPO_TOKEN=tu_token_de_expo
```

Podés generar ese token en Expo Dashboard (Account > Access Tokens).

**Importante**: En Expo, solo las variables que empiezan con `EXPO_PUBLIC_` son accesibles desde la app. Las otras se usan en backend/Docker.

## Notificaciones Push (Sprint 3)

Para habilitar envio real por Firebase Cloud Messaging:

1. Instalar dependencias nuevas:

```bash
npm install
cd backend && npm install
```

2. Configurar variables en `.env`:

- `JWT_SECRET`
- `FIREBASE_PROJECT_ID`
- `FIREBASE_CLIENT_EMAIL`
- `FIREBASE_PRIVATE_KEY` (respetando saltos de linea con `\\n`)
- `EXPO_PUBLIC_EAS_PROJECT_ID` (para obtener token push en frontend)

3. Flujo implementado:

- Login exitoso en app solicita permiso del sistema operativo para notificaciones.
- Si el permiso se concede, se captura el device token y se persiste en backend por usuario.
- Cuando se agregan participantes nuevos a una juntada, backend dispara push al receptor.
- Cuando se agrega un gasto en juntada, backend envia alerta a participantes segun preferencias.
- El cron del backend evalua servicios con vencimiento en 48h y emite recordatorios.
- Desde Perfil, el usuario puede abrir Configuracion de notificaciones y activar/desactivar:
	- Nuevos gastos
	- Recordatorios de vencimiento
	- Nuevas juntadas
- El backend persiste estas preferencias por usuario y bloquea futuros envios de categorias desactivadas.

### Job de recordatorios

Los recordatorios (vencimientos de servicios, servicios variables y gastos pendientes) también se pueden correr como un script que hace una pasada y termina:

```bash
cd backend
npm run job:reminders     # equivalente a: node src/jobs/reminders.js
```

- Termina con código `0` si todo salió bien y `1` si la base no está disponible o algo falla.
- Un recordatorio no se envía dos veces el mismo día aunque el job corra varias veces.
- Por defecto la API sigue corriendo el cron todos los días a las 9 (hora de Argentina). Con `REMINDERS_CRON_ENABLED=false` la API no lo inicia: es lo que se usa en ECS, donde hay varias réplicas y los recordatorios los dispara una tarea programada.

4. Nota importante sobre Expo Go:

- En SDK 53+ de Expo, las notificaciones push remotas no funcionan completas en Expo Go.
- Para probar push end-to-end en iPhone/Android, usa un Development Build.
- Si queres seguir en Expo Go, la app no se rompe, pero el registro de token puede omitirse.