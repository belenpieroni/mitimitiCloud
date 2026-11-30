# AI-DECISIONS

Registro de las decisiones técnicas de Miti Miti en las que usamos herramientas de IA durante la cursada de Desarrollo de Software Cloud (UTN FRLP).

## Para qué existe este documento

En el equipo usamos asistentes de IA para generar código, infraestructura y documentación. Este archivo deja asentado, para cada decisión relevante, qué propuso la IA y qué revisamos, cambiamos o descartamos nosotros, con la evidencia que lo respalda (commits, tests, deploys, consola de AWS).

Criterios que seguimos:

- La IA propone y el integrante responsable decide.
- Las correcciones que se ven entre commits están citadas con su hash.

Equipo: Belén Pieroni, Ivo Balduzzi, Martina Lopez, Thiago Perez y Oriana Acosta.

Herramientas usadas: Claude, ChatGPT, Gemini.

## Índice

| N° | Decisión | Área | Integrante |
|---|---|---|---|
| 1 | Diseño del esquema SQL y migración de `db.json` a PostgreSQL | Datos | Thiago Perez |
| 2 | Servicio de notificaciones push y recordatorios programados | Backend | Thiago Perez (ajustes de Oriana Acosta) |
| 3 | Red en 2 AZs, RDS PostgreSQL 16, Secrets Manager y migración one-off | Infraestructura | Thiago Perez |
| 4 | ECS Fargate, ALB + CloudFront, `/health` y apagado ordenado | Infraestructura / Backend | Ivo Balduzzi |
| 5 | Pipeline de CI y deploy continuo con OIDC | CI/CD | Ivo Balduzzi |
| 6 | Logs estructurados con Pino y `requestId` | Backend / Observabilidad | Oriana Acosta |
| 7 | Subida de tickets a S3 con URL prefirmada y OCR con Textract | Backend / Infraestructura | Oriana Acosta |
| 8 | Pool de conexiones a RDS con SSL | Backend / Datos | Oriana Acosta |
| 9 | Tests de integración con Jest + Supertest contra PostgreSQL y fix de acuerdos entre viviendas | Testing / Backend | Martina Lopez |
| 10 | Estructura base del frontend: navegación, theme y balance | Frontend | Belén Pieroni |
| 11 | Endpoint controlado de error 500 para la demo de observabilidad | Backend / Observabilidad | Belén Pieroni |
| 12 | Log groups de CloudWatch con retención de 30 días | Infraestructura / Observabilidad | Belén Pieroni |
| 13 | Alarmas de CloudWatch y notificaciones por SNS | Infraestructura / Observabilidad | Belén Pieroni |
| 14 | Dashboard de salud `MitiMiti-Salud` | Observabilidad | Belén Pieroni |
| 15 | Deploy de la app en AWS y rol de OIDC con el formato inmutable del `sub` | Infraestructura / CI/CD | Belén Pieroni |
| 16 | Job de recordatorios independiente y regla de EventBridge cada 48 hs | Backend / Infraestructura | Martina Lopez |

---

## 1. Diseño del esquema SQL y migración de `db.json` a PostgreSQL

**Integrante:** Thiago Perez. **Commits:** `ea1dbdb`, con cambios posteriores en `760672f`, `bd1a60d` (Ivo Balduzzi) y `7ef4b34`/`24d1869` (Oriana Acosta).

**Problema**
El backend guardaba todo en `backend/data/db.json`. Eso no soporta escrituras concurrentes, no tiene integridad referencial y no corre en más de una réplica: con dos tareas de ECS, cada una tendría su propio archivo. Para llevarlo a AWS hacía falta una base relacional (RDS PostgreSQL) y un esquema que reflejara juntadas, vivienda, deudas y usuarios.

**Prompt / Herramienta**
Claude, solo para revisar. Thiago diseñó el esquema y escribió la migración a mano, y después le pidió a Claude que corroborara que todas las relaciones entre tablas estuvieran bien. No se conservó el prompt.

**Output de IA**
Una revisión de las relaciones del esquema. La IA no generó el código.

El resultado commiteado en `ea1dbdb` (`backend/src/migrations/schema.sql` y `seed.js`):
- UUID como PK, `NUMERIC(12,2)` para montos, `TIMESTAMPTZ` para fechas de auditoría.
- Tablas hijas con `ON DELETE CASCADE` (`juntada_gastos`, `vivienda_miembros`, etc.) y `ON DELETE SET NULL` donde el recurso tiene que sobrevivir al creador (`juntadas.creador_id`).
- Participantes y pagadores de gastos guardados por nombre (`TEXT`/`TEXT[]`), igual que en `db.json`, en lugar de FK a `usuarios`.
- Esquema idempotente (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`) que `db.js` aplica en cada arranque.
- `seed.js` que lee `db.json` y reemplaza los IDs no UUID con `normalizeId`.

**Validación / Corrección humana**
- Correcciones visibles en el historial:
  - Los subgrupos empezaron con una tabla intermedia `subgrupo_integrantes`. En `bd1a60d` Ivo los pasó a una columna `juntada_subgrupos.integrantes UUID[]` y el esquema hace `DROP TABLE IF EXISTS subgrupo_integrantes`.
  - El esquema creció de forma incremental con `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` (estado de pago, `fecha_pago`, `is_variable`, `acuerdo_id`) en vez de recrear tablas, para no perder datos en bases ya inicializadas.
  - `vivienda_servicios.monto` pasó a aceptar `NULL` (`ALTER COLUMN monto DROP NOT NULL`) para soportar servicios de monto variable.
- Hoy el esquema se verifica en CI: el job `backend-tests` lo aplica con `psql -v ON_ERROR_STOP=1` sobre `postgres:16` antes de correr los tests (ver entrada 9). En AWS lo aplica la Lambda de migración (ver entrada 3), que devuelve la lista de tablas creadas.
- `seed.js` no acompañó la evolución del esquema: sigue insertando en `subgrupo_integrantes`, una tabla que el esquema elimina, y en la columna `juntada_pagos_deudas.fecha`, que no existe. Por eso las juntadas con subgrupos o con pagos de deudas fallan al cargarse. El esquema no tiene este problema; afecta solo la carga inicial de datos desde `db.json`.

---

## 2. Servicio de notificaciones push y recordatorios programados

**Integrante:** Thiago Perez (`dba281f`, `ea1dbdb`). **Ajustes:** Oriana Acosta (`7ef4b34`, `24d1869`).

**Problema**
Los convivientes tienen que enterarse de gastos nuevos, juntadas nuevas y vencimientos de servicios sin abrir la app. Hacía falta mandar push a los dispositivos, respetar qué categorías quiere recibir cada usuario, guardar un historial para la pantalla de notificaciones y no repetir el mismo recordatorio en un día.

**Prompt / Herramienta**
El servicio base ya venía del proyecto anterior a esta cursada, así que su desarrollo no se registra acá. El uso de IA documentado en esta entrada es el de los ajustes de Oriana Acosta, al final.

**Output de IA**
La propuesta de la IA para los ajustes de las alertas está al final de la entrada.

La implementación actual (`backend/src/services/pushNotificationService.js` y `cronService.js`):
- Envío con Expo Push (`expo-server-sdk`): valida tokens con `Expo.isExpoPushToken` y manda en chunks con `chunkPushNotifications`.
- Preferencias por categoría en columnas booleanas de `usuarios` (`notif_nuevos_gastos`, `notif_recordatorios_vencimiento`, `notif_nuevas_juntadas`), resueltas con `PREF_COLUMN_MAP`.
- Historial en `notificaciones_usuario`, insertado en una transacción. Tokens por dispositivo en `usuario_device_tokens` con PK `(usuario_id, token)`.
- Cron con `node-cron` todos los días a las 09:00 (`America/Argentina/Buenos_Aires`): reinicia servicios variables vencidos, avisa 3 días y 1 día antes del vencimiento, repite cada 3 días en servicios vencidos y cada 7 días en gastos impagos.
- Deduplicación en `notificacion_recordatorios_enviados` con `UNIQUE (servicio_id, fecha_recordatorio)`.

**Validación / Corrección humana**
- Criterio de frecuencia: los avisos quedaron a 3 días y a 1 día del vencimiento, y la insistencia en mora se separó por tipo (cada 3 días en servicios, cada 7 en gastos) para no saturar a los usuarios con notificaciones diarias.
- La deduplicación por `(servicio_id, fecha_recordatorio)` garantiza un solo recordatorio por servicio y por día.
- Corrección visible: `4e12ffc` (Martina Lopez) restauró el guard `require.main === module` para que importar `app.js` en los tests no arranque el cron (ver entrada 9).

Ajustes de Oriana Acosta (`24d1869`), con Claude 3.5 Sonnet / ChatGPT según su bitácora:
- **Prompt:** "En mi app de React Native con Expo Notifications y backend Express, los usuarios en Android no reciben las alertas en segundo plano cuando se los invita a una juntada o gasto de vivienda. Además, al tocar la notificación push, la app se abre en la pantalla de inicio y no navega al detalle correspondiente. ¿Qué configuración falta en Android para que suenen las notificaciones con alta prioridad y cómo configuro el listener de Expo Notifications junto con React Navigation para hacer deep linking hacia la pantalla correcta?"
- **Propuesta de la IA:** crear el canal `default` con importancia máxima, porque Android 8 o superior necesita un canal; mandar `channelId: 'default'` y `priority: 'high'` desde el backend; y usar `createNavigationContainerRef` con los listeners de respuesta para navegar a la juntada o a la vivienda según `data.type` (`juntada_invite` o `vivienda_invite`).
- **Qué quedó en el código:** las tres cosas, en `AppNavigator.jsx` y `pushNotificationService.js`. Además, no se muestra la alerta ni suena si el usuario ya está en la pantalla de notificaciones.
- **Verificación (según Oriana):** mandó una invitación a otro dispositivo Android físico. La notificación llegó con sonido en segundo plano y, al tocarla, se abrió el detalle de la juntada.

---

## 3. Red en 2 AZs, RDS PostgreSQL 16, Secrets Manager y migración one-off

**Integrante:** Thiago Perez. **Tareas:** MT-11, MT-16, MT-17, MT-18 y MT-19. **Commits:** `af76931`, `2a18b5b`, `5f4e2d4` (MT-11, PR #3); `dc10f3d`, `0bc04ba`, `60bc6f5`, `ffbb20e` (MT-16, PR #4); `adc145c`, `02c1e23`, `a2edf65` (MT-17, PR #5); `24289de`, `0db77d2`, `b65b6cb`, `3ce4d16` (MT-18, PR #6); `fda3363`, `4754ae0`, `532619d`, `dbcbdd3` (MT-19, PR #7).

**Problema**
Hacía falta la base de la infraestructura en AWS con CDK: una red donde la base no quede expuesta a Internet, credenciales fuera del código y una forma de aplicar el esquema en RDS sin que las réplicas del backend compitan por crear las tablas. Todo dentro de los límites del plan gratuito de AWS.

**Prompt / Herramienta**
Claude en el chat de claude.ai. Los commits no llevan trailer de IA; el uso queda registrado en esta entrada.

La misma conversación empezó con el reparto de las 27 tarjetas de Jira por área. Después Thiago subió el código y pidió:

> "me toco ser la persona 1, asi que ayudame armar el proyecto, te comparto el repo, y me decis como tneog que hacer las ramas, cada commit, y las PR"

La IA no tenía acceso a la cuenta de AWS. Thiago corrió cada comando en su terminal y pegaba la salida o el error en el chat.

**Output de IA**
La IA entregó el proyecto CDK completo como 15 parches de git, repartidos en 5 ramas encadenadas (`cdk-setup` → `vpc` → `secrets` → `rds` → `db-migration`), con una guía paso a paso y el texto de los PRs. Thiago aplicó cada parche, lo commiteó y lo desplegó. Los parches compilaban y pasaban `cdk synth`, pero no estaban probados en AWS.

Lo que propuso distinto de las tarjetas:
- **Subredes de ECS:** MT-16 las pedía aisladas. Sin salida a Internet el backend no puede mandar push ni bajar la imagen de ECR, así que propuso ECS en subredes privadas con NAT y RDS en las aisladas.
- **Migración:** una Lambda que se ejecuta una sola vez con el mismo `schema.sql` del backend, y `DB_RUN_MIGRATIONS=false` para que las réplicas no creen las tablas al arrancar.
- **Commits:** Conventional Commits (`feat(infra):`, `fix(infra):`) en lugar del prefijo `infra:` de las tarjetas.

También avisó que el NAT cobra alrededor de USD 32 por mes aunque nadie use la app, y que había un `EXPO_TOKEN` real en `.env.example`.

Lo que salió de los parches y después se corrigió a partir de los errores del deploy:
- Security groups llamados `sg-alb`, `sg-ecs` y `sg-rds` (`0bc04ba`).
- RDS con `PostgresEngineVersion.VER_16_9`, backups de 7 días y `maxAllocatedStorage: 50` (`24289de`).

**Validación / Corrección humana**

Lo que hizo Thiago:
- Desplegó los stacks en la cuenta real. Así aparecieron los tres errores de abajo, que `cdk synth` no detecta.
- Pidió los mensajes de commit en español. Como los tres de la primera rama ya estaban subidos en inglés, los rehizo con `git reset --soft` y `push --force-with-lease`, sin cambiar los archivos.
- Cambió el formato de los PRs para usar el de los compañeros, y siguió con las ramas encadenadas sin esperar la aprobación de la primera.
- Destrabó el bootstrap con varias pruebas: la primera rama no tenía stacks y `cdk bootstrap` respondía "This app contains no stacks", incluso indicando cuenta y región como sugirió primero la IA. Funcionó al correrlo fuera de `infra/`.

Errores de la propuesta que aparecieron en el deploy. Thiago pasó cada error, la IA propuso el arreglo y el diff se revisó antes de commitear:
- `ffbb20e`: AWS no permite nombres de security group con prefijo `sg-`, porque lo reserva para los IDs. Se renombraron a `mitimiti-alb-sg`, `mitimiti-ecs-sg` y `mitimiti-rds-sg`.
- `b65b6cb`: el plan gratuito no acepta retención de backups mayor a 1 día. Se bajó de 7 a 1 día y se quitó también el autoescalado de almacenamiento (`maxAllocatedStorage`), por precaución: AWS solo había rechazado los backups. Se mantuvieron `storageEncrypted` y `RemovalPolicy.SNAPSHOT`.
- `3ce4d16`: el deploy siguiente falló con `Cannot find version 16.9 for postgres`, porque fijar la versión menor depende de que RDS la siga ofreciendo. Se pasó a `PostgresEngineVersion.of('16', '16')` y RDS toma la última 16.x.

Otros puntos:
- `02c1e23`: había un `EXPO_TOKEN` real en `.env.example` y se reemplazó por un placeholder. El token ya está revocado en Expo.
- Decisiones de diseño que quedaron en el código:
  - Subredes `public` (ALB), `app` (ECS, salida por NAT) y `data` (RDS, aislada, sin ruta a Internet). SGs encadenados: el ALB llega a ECS solo por el 3000 y ECS llega a RDS solo por el 5432. `rdsSecurityGroup` tiene `allowAllOutbound: false`.
  - Un solo NAT Gateway para las dos AZs: es más barato, pero es un punto único de falla para la salida a Internet (Expo Push y ECR) si se cae esa AZ. RDS es Single-AZ por costo. Las dos cosas están comentadas como límites del MVP.
  - Endpoint de gateway para S3, así el tráfico de tickets no pasa por el NAT.
  - `JWT_SECRET` se genera en Secrets Manager. El secreto tiene `RemovalPolicy.RETAIN`.
  - El esquema lo aplica una Lambda dentro de la VPC, invocada a mano, en una transacción y con SSL. ECS corre con `DB_RUN_MIGRATIONS=false` (`532619d`), así que las réplicas no ejecutan DDL al arrancar.

Verificación en AWS (us-east-1):
- Los cuatro stacks se desplegaron el 14/11. Al 29/11, consultados con la AWS CLI, `VpcStack`, `SecretsStack` y `RdsStack` están en `UPDATE_COMPLETE` y `DbMigrationStack` en `CREATE_COMPLETE`.
- Red: 6 subredes (`public`, `app` y `data`) en `us-east-1a` y `us-east-1b`, y los tres security groups con los nombres corregidos.
- RDS: `mitimiti-db` en `available`, PostgreSQL 16.13, `db.t4g.micro`, sin acceso público, almacenamiento cifrado y 1 día de backups.
- Migración: el log `/mitimiti/db-migration` muestra la ejecución del 14/11 a las 21:18 (hora argentina) con `migration applied` y la lista de las 17 tablas, las mismas que define `schema.sql`.
- Revisión de pares: Ivo Balduzzi aprobó los PRs #3 a #7, con comentarios, y los mergeó el 18/11.

---

## 4. ECS Fargate, ALB + CloudFront, `/health` y apagado ordenado

**Integrante:** Ivo Balduzzi. **Commits:** `e8627aa`, `d7fc603`, `aa1da6d`, `f89d838`, `d90e9f3`, `e84dcca`, `3dd3a83` (tareas MT-5, MT-12 y MT-13; PRs #8, #9 y #10).

**Problema**
El backend tenía que correr en contenedores administrados, con dos réplicas detrás de un balanceador, por HTTPS para que la app Expo pueda consumirlo, sin cortar requests en cada deploy y sin mandar tráfico a una réplica que perdió la conexión con la base.

**Prompt / Herramienta**
Claude Code en la web (claude.ai/code) con Claude Opus 5.5. Los commits tienen el trailer `Co-Authored-By: Claude Opus 5.5` y el enlace a la sesión en `Claude-Session`.

Prompt: las historias de usuario y los criterios de aceptación de Jira de MT-5 (`GET /health`), MT-12 (ECS Fargate) y MT-13 (ALB + CloudFront), pegados tal cual, con el pedido de implementarlas sobre el repo. Las cinco tareas de Ivo (estas tres y las de la entrada 5) se trabajaron en la misma sesión.

La sesión web entregó las ramas ya commiteadas (un `git bundle`) y el texto de los PRs. Claude Code en VS Code aplicó ese bundle sobre `main`, revisó el diff, pusheó las ramas y abrió los PRs.

**Output de IA**
Ivo no le pidió cambios a la IA. Lo que figura abajo como "commiteado" es lo que la IA propuso, sin modificaciones de contenido. Antes del push solo se cambió el autor de los commits, que la IA había dejado con un mail provisorio, por la cuenta de GitHub de Ivo. Por eso los hashes del repo no coinciden con los de la sesión web.

Lo commiteado:
- `EcsStack`: Fargate con 0.25 vCPU y 512 MiB, 2 réplicas en subredes `app` sin IP pública, circuit breaker con rollback y 60 s de gracia para el health check. Secretos inyectados desde Secrets Manager.
- `AlbStack`: ALB en subredes públicas con health check a `/health` cada 15 s, timeout de 5 s, 2 checks para cambiar de estado y 30 s de deregistration delay. Delante, CloudFront con redirección a HTTPS, todos los métodos y caché desactivada.
- `GET /health`: hace `SELECT 1` con un timeout propio de 3 s y responde 200 o 503.
- `shutdown.js`: con SIGTERM deja de aceptar conexiones, cierra el pool y sale antes de los 25 s.

**Validación / Corrección humana**
- Criterios que se ven en el código:
  - El timeout de `/health` (3 s, configurable con `HEALTH_DB_TIMEOUT_MS`) queda por debajo del timeout del ALB (5 s). Así la réplica responde 503 explícito en vez de que el ALB lo cuente como timeout. `/health` se monta antes de `cors` y del logger, y responde con `Cache-Control: no-store` para que CloudFront no lo cachee.
  - El corte forzado del apagado (25 s) queda por debajo de los 30 s que ECS espera antes de mandar SIGKILL. El Dockerfile ejecuta `node` directo para que el proceso reciba la señal (`d7fc603`).
  - CloudFront le da HTTPS a la app sin comprar dominio ni certificado de ACM. El tramo CloudFront → ALB va por HTTP (`OriginProtocolPolicy.HTTP_ONLY`). Así la app consume la API por HTTPS sin depender de un dominio propio.
- El guard `require.main === module` que agregó este commit para poder importar la app en tests se perdió después en el PR del logger y lo restauró Martina Lopez en `4e12ffc` (ver entrada 9).

- Revisión antes de publicar: Ivo revisó el código. En VS Code se verificó que el bundle partiera del `main` vigente (`e7603d9`), que las ramas siguieran apiladas (`infra/ecs-fargate` → `infra/alb` → `ci/cd-deploy`) y que el diff coincidiera con lo que describían los PRs.
- Revisión de pares: Oriana Acosta mergeó los PRs #8, #9 y #10 el 20/11. En GitHub no quedaron reviews formales ni comentarios.

---

## 5. Pipeline de CI y deploy continuo con OIDC

**Integrante:** Ivo Balduzzi. **Commits:** `9456239`, `f89af95`, `9a03fb2`, `b607af8`, `6d8fa06` (tareas MT-14 y MT-15; PRs #11, #12 y #13).

**Problema**
Cada PR tenía que validar automáticamente el backend, la infraestructura y la imagen Docker. Cada merge a `main` tenía que desplegarse en ECS sin guardar access keys de AWS en GitHub.

**Prompt / Herramienta**
Claude Code en la web con Claude Opus 5.5, en la misma sesión que la entrada 4 (trailers `Co-Authored-By` y `Claude-Session` en los commits).

Prompt: las historias de usuario y los criterios de aceptación de Jira de MT-14 (CI en GitHub Actions) y MT-15 (CD a ECS con OIDC), pegados tal cual. El pedido de usar OIDC en vez de access keys ya venía en el criterio de aceptación de MT-15.

**Output de IA**
Igual que en la entrada 4: Ivo no le pidió cambios a la IA, y los workflows y el rol que figuran abajo son lo que la IA propuso. El arreglo del `package-lock.json` (`9456239`) también lo detectó y lo hizo la IA, porque sin ese arreglo `npm ci` fallaba en el job nuevo.

Lo commiteado:
- `ci.yml`: tres jobs. Tests del backend contra un servicio `postgres:16` con el esquema aplicado. Chequeo de tipos y `cdk synth` sin credenciales. Build de la imagen sin push. Además, `concurrency` cancela corridas viejas de la misma rama.
- `deploy.yml`: se dispara con `workflow_run` cuando CI termina bien sobre `main`. Se autentica con OIDC, sube la imagen a ECR con tag de SHA y `latest`, fuerza el deploy en ECS y espera `services-stable`.
- `GithubOidcStack`: rol que solo puede asumir `repo:belenpieroni/mitimitiCloud:ref:refs/heads/main`, con permisos limitados a push en el repo de ECR y a `ecs:UpdateService`/`DescribeServices`.

**Validación / Corrección humana**
- Criterios que se ven en el código:
  - Se omite `environment:` en el job de deploy a propósito: con un environment, GitHub cambia el claim `sub` del token a `repo:...:environment:<nombre>` y deja de coincidir con la trust policy del rol, que exige la rama `main`.
  - El deploy solo corre si CI terminó con `success` y se disparó por `push`. Hace checkout de `workflow_run.head_sha`, así se despliega el mismo commit que pasó los tests y no el último de `main`.
  - `concurrency: deploy-production` con `cancel-in-progress: false`: si llegan dos merges seguidos, el segundo espera en vez de cortar un deploy a medias.
  - El paso de deploy tolera que el servicio de ECS todavía no exista, para poder subir la primera imagen antes de `cdk deploy EcsStack`.
  - El stack acepta por contexto el ARN de un proveedor OIDC existente, porque AWS permite uno solo por cuenta (`9a03fb2`).
- `9456239`: `npm ci` fallaba en CI porque `package-lock.json` no estaba sincronizado con `package.json`. El mismo problema volvió a aparecer y Oriana lo corrigió en `f302e63`.

- Revisión de pares: Oriana Acosta mergeó los PRs #11, #12 y #13 el 20/11, sin reviews formales en GitHub. El #13 existe porque el #12 estaba apilado sobre `infra/alb` y se mergeó en esa rama. El #13 llevó ese cambio a `main`.
- Ejecución del CD: el workflow `CD - Deploy a ECS` corrió 7 veces entre el 20/11 y el 27/11, y todas fallaron en el paso "Autenticar contra AWS con OIDC" con `Credentials could not be loaded`. El repo no tenía cargada la variable `AWS_DEPLOY_ROLE_ARN`, que sale de desplegar `GithubOidcStack` (pasos descriptos en `infra/README.md`). Las corridas se pueden ver en la pestaña Actions de GitHub. Belén Pieroni lo resolvió el 28/11 (entrada 15) y desde entonces el CD despliega en cada merge a `main`.
- CI verificado: el workflow `CI` corre en verde sobre `main` y en todos los PRs posteriores. Además ya frenó un error real: el 26/11, en `feat/textract-ocr`, la corrida falló y el PR se corrigió antes del merge.

---

## 6. Logs estructurados con Pino y `requestId`

**Integrante:** Oriana Acosta. **Commit:** `5f24f9c`.

**Problema**
Con dos réplicas detrás de un ALB, los `console.log` sueltos en CloudWatch no permiten seguir un request ni filtrar por estado o ruta. Además, el backend maneja contraseñas, tokens y CBU que no pueden quedar en los logs.

**Prompt / Herramienta**
Claude 3.5 Sonnet / ChatGPT, según la bitácora de Oriana.

> "Necesito implementar logging estructurado en formato JSON para un backend Node.js/Express desplegado en AWS ECS Fargate que envía logs a CloudWatch. Requiero:
> 1. Generar o propagar un `x-request-id` (UUIDv4) en cada petición para trazabilidad de extremo a extremo.
> 2. Medir el tiempo de respuesta y registrar método, ruta, statusCode y userId al finalizar la petición.
> 3. Omitir el endpoint `/health` del Application Load Balancer para no saturar CloudWatch.
> 4. Redactar automáticamente campos sensibles (authorization headers, passwords, tokens, CBUs).
> 5. Integrar el logger hijo con el middleware global de errores (`errorHandler.js`).
>
> ¿Conviene usar `pino-http` o construir un middleware propio con la librería base `pino`?"

**Output de IA**
Recomendó no usar `pino-http`, por la cantidad de datos que escribe en cada log y lo que eso suma en la ingesta de CloudWatch, y armar un middleware propio sobre `pino`. También propuso la configuración de `redact`, el nivel como texto, el logger hijo con `requestId` y que `errorHandler` use `req.log.error`.

Lo commiteado (`backend/src/middleware/logger.js`): logger JSON con nivel configurable por `LOG_LEVEL`. Un middleware reutiliza el `x-request-id` entrante o genera uno, lo devuelve en la respuesta y crea un `req.log` hijo con el `requestId`. Al terminar el request loguea ruta sin query string, método, status, tiempo y `userId`, con nivel `error`/`warn`/`info` según el status.

**Validación / Corrección humana**
- Criterios que se ven en el código:
  - `redact` sobre `authorization`, `password`, `token` y `cbu`.
  - El nivel sale como texto (`formatters.level`) y no como número, para filtrar en CloudWatch Logs Insights.
  - `/health` no se loguea: el ALB lo consulta cada 15 s por réplica y llenaría el log group.
- Regresión introducida y corregida: este PR perdió el guard `require.main === module` de `app.js`, así que cualquier `require('./app')` abría el puerto y arrancaba el cron. Lo restauró Martina Lopez en `4e12ffc`.
- `22ca74c` (Martina Lopez) reemplazó `uuid` por `crypto.randomUUID`, porque `uuid@14` es solo ESM y Jest no puede cargarlo.

- Revisión de pares: Martina Lopez aprobó y mergeó el PR #14. Dejó anotada la pérdida del guard y avisó que la iba a restaurar con los tests.
- Verificación en CloudWatch: Oriana consultó Logs Insights filtrando por `requestId`. La prueba del 28/11 de la entrada 11 muestra lo mismo: los dos eventos del request aparecen con el mismo `requestId`.
- Contraseñas: no quedan en los logs porque `requestLogger` no registra el body ni los headers. Las reglas de `redact` son una segunda barrera por si algún log los incluyera. Al 30/11, en `/mitimiti/ecs/backend` no hay eventos con `[Redacted]`, y el `POST /api/auth/login` registrado solo tiene ruta, método, status, tiempo y `userId`.

---

## 7. Subida de tickets a S3 con URL prefirmada y OCR con Textract

**Integrante:** Oriana Acosta. **Commits:** `3f83f96`, `100ffc6`, `7e633d6`, `fc51ec4`, `1b2e026`, `58c6c36`.

**Problema**
Las fotos de tickets se guardaban en el disco del contenedor (`backend/src/uploads`), que en Fargate es efímero y no se comparte entre réplicas. Además, el OCR local con Tesseract era pesado para el contenedor y poco preciso con tickets argentinos.

**Prompt / Herramienta**
Claude 3.5 Sonnet / ChatGPT, según la bitácora de Oriana.

Prompt para S3:

> "En AWS ECS Fargate el almacenamiento en disco local (`/tmp` o `./uploads`) es efímero y se pierde cada vez que se reinicia una tarea o se hace un nuevo despliegue. Quiero reemplazar la subida de comprobantes con Multer por el patrón de URLs prefirmadas de S3 usando `@aws-sdk/s3-request-presigner` (AWS SDK v3 modular en Node.js).
> Necesito un endpoint `POST /api/vivienda/tickets/upload-uri` que valide que el archivo sea imagen (JPEG, PNG, WebP con un máximo de 10 MB), genere una clave en S3 con la estructura `tickets/<userId>/<timestamp>-<uuid>.<ext>`, y retorne una URL firmada de subida que dure 5 minutos para que la app suba la foto directamente por PUT a S3 sin pasar los bytes por el servidor Express."

Prompt para Textract:

> "Quiero procesar los tickets subidos a S3 usando Amazon Textract en Node.js con `@aws-sdk/client-textract`. ¿Conviene usar `DetectDocumentText` o `AnalyzeExpense`? Necesito un endpoint `POST /api/vivienda/tickets/analizar` que reciba la key del objeto en S3, extraiga el total a pagar y la fecha de emisión del ticket, y normalice montos argentinos (con puntos de miles y comas decimales) y fechas a formato ISO YYYY-MM-DD. Además, si Textract falla o la foto no se entiende, no quiero que el servidor tire un error 500, sino implementar degradación elegante para que el usuario pueda escribir el monto manualmente sin que se rompa la app."

**Output de IA**
- S3: el módulo `s3Service.js` con la validación de formato y tamaño en el servidor, la key por usuario y `getSignedUrl` con 300 s. El patrón de URL prefirmada ya venía en el pedido.
- Textract: recomendó `AnalyzeExpense` en vez de `DetectDocumentText`, porque devuelve campos con significado (`TOTAL`, `AMOUNT_DUE`, `INVOICE_RECEIPT_DATE`) y evita buscar el total con expresiones regulares sobre texto suelto. También propuso `parseMonto()`, `normalizarFecha()` y responder 200 con `total: null` si Textract falla.

Lo commiteado:
- `s3Service.js`: URL prefirmada de `PutObject` válida por 5 minutos, con whitelist de content types (jpeg, png, webp), límite de 10 MB y key `tickets/<userId>/<timestamp>-<uuid>.<ext>`.
- `S3Stack`: bucket privado con CORS para `PUT`/`GET`. El task role tiene `grantReadWrite` sobre el bucket y `textract:AnalyzeExpense`.
- `textractService.js`: `AnalyzeExpense` sobre el objeto en S3, con normalización de montos en formato argentino y estadounidense, y de fechas a ISO. Si Textract falla, degrada a una respuesta sin datos en lugar de romper el alta del gasto (`1b2e026`).

**Validación / Corrección humana**
- `58c6c36`: el endpoint `POST /api/vivienda/tickets/analizar` aceptaba cualquier `key`, así que un usuario autenticado podía mandar a analizar el ticket de otro. La propuesta de la IA no lo contemplaba: lo detectó Martina Lopez en la revisión del PR #16, probándolo en local con dos usuarios. Se agregó la validación: la key tiene que empezar con `tickets/`, no puede contener `..` ni `\`, y tiene que empezar con `tickets/<req.user.id>/` (si no, responde 403).
- La región es `us-east-1` porque Textract no está disponible en `sa-east-1` (comentado en `infra/lib/config.ts`).
- `04c1295`: al agregar la ruta de subida, `POST /acuerdos` había quedado llamando a `crearGasto` por un error de copiado. Martina Lopez lo encontró en la revisión del PR #15 y Oriana restauró `guardarAcuerdo`.
- `textract:AnalyzeExpense` usa `resources: ['*']` porque esa acción de IAM no admite restricción por recurso; el acceso a los objetos queda acotado por el `grantReadWrite` sobre el bucket de tickets.

- Revisión de pares: Martina Lopez aprobó y mergeó los PRs #15, #16 y #18.
- Verificación automática: los 16 tests de `tickets.test.js` (entrada 9) cubren la URL prefirmada, el comando que se envía a Textract, la normalización del total y la fecha, la degradación y el 403 con una key ajena. Textract está simulado.
- Verificación en AWS: el bucket `mitimiti-tickets-<cuenta>` existe, con los cuatro bloqueos de acceso público activos. Al 30/11 no tiene objetos y Textract no tiene métricas en la cuenta del equipo, así que el recorrido completo con un ticket real todavía no se hizo contra la API desplegada (figura como pendiente en el README).
- Límite actual: la app todavía no usa estos endpoints. `uploadService.js` sube a `POST /api/uploads` y `ocrService.js` escanea con `POST /api/uploads/scan`, que guardan en el disco del contenedor y no usan Textract. La parte de S3 y Textract está resuelta en el backend y la infraestructura; falta conectarla en el frontend.
- Según Oriana, además lo probó en una rama local, con su celular.

---

## 8. Pool de conexiones a RDS con SSL

**Integrante:** Oriana Acosta. **Commit:** `7b6db86` (TASK-06).

**Problema**
RDS PostgreSQL 16 exige SSL (`rds.force_ssl = 1`) y el pool de `pg` conectaba sin cifrar. Además, con autoescalado de ECS, cada réplica abre su propio pool y la suma puede pasar el límite de conexiones de una `db.t4g.micro`.

**Prompt / Herramienta**
Claude 3.5 Sonnet / ChatGPT, según la bitácora de Oriana.

> "Tengo un backend Express en AWS ECS Fargate que se conecta a una base de datos PostgreSQL 16 en Amazon RDS en subredes privadas. RDS exige SSL obligatorio (`rds.force_ssl=1`). ¿Cómo configuro el pool de conexiones de la librería `pg` (`node-postgres`) en Node.js? Necesito:
> 1. Determinar el valor de `max` conexiones considerando réplicas Fargate con autoscaling y una instancia `db.t4g.micro`.
> 2. Configurar SSL de manera que funcione en producción contra el endpoint de RDS sin tener que descargar ni copiar archivos .pem locales en la imagen Docker.
> 3. Mantener compatibilidad con desarrollo local donde no se usa SSL."

**Output de IA**
- `max: 15`: con unas 112 conexiones en una `db.t4g.micro` y hasta 4 réplicas, el máximo es 60 (cerca del 54 %) y queda margen para la Lambda de migración y tareas administrativas.
- SSL solo si `DB_SSL` es `true` o en producción, con `rejectUnauthorized: false` para no empaquetar `global-bundle.pem`.

Lo commiteado (`backend/src/db.js`): SSL activo si `DB_SSL=true`, o en producción salvo que `DB_SSL=false`. `max: 15`, `idleTimeoutMillis: 30000` y `connectionTimeoutMillis: 5000`.

**Validación / Corrección humana**
- El valor de `max` está justificado en el código: 4 tareas en pico × 15 = 60 conexiones, por debajo de las ~110 de una `db.t4g.micro`, y queda margen para la Lambda de migración y conexiones administrativas. Hoy el servicio no tiene autoescalado: corre con 2 tareas fijas (30 conexiones como máximo) y llega a 4 solo durante un deploy (`maxHealthyPercent: 200`).
- `connectionTimeoutMillis: 5000` evita que un request quede colgado si la base no responde. El health check tiene su propio timeout de 3 s (entrada 4).
- `ssl: { rejectUnauthorized: false }` cifra la conexión sin tener que empaquetar el bundle de CA de RDS en la imagen. La contra es que no valida la identidad del servidor. RDS está en subredes aisladas y solo recibe tráfico de los security groups autorizados, lo que acota ese riesgo. La Lambda de migración usa la misma configuración, así backend y migración conectan igual.
- `EcsStack` inyecta `DB_SSL=true` y `NODE_ENV=production`. `infra/README.md` documenta que, sin SSL, RDS rechaza la conexión y `/health` responde 503.

- Revisión de pares: Martina Lopez aprobó y mergeó el PR #17.
- Verificación en AWS (30/11): `/health` responde 200 a través de CloudFront, con 2 tareas en ejecución, y hace un `SELECT 1` contra RDS. El parámetro `rds.force_ssl` está en 1, así que esa conexión solo puede ser con SSL. El máximo de conexiones del 28 al 30/11 fue de 8.
- Según la bitácora de Oriana, además consultó `pg_stat_ssl` en la base y la sesión figuraba con SSL y TLSv1.3.

---

## 9. Tests de integración con Jest + Supertest contra PostgreSQL

**Integrante:** Martina Lopez. **Tareas:** MT-21, MT-22, MT-23 y MT-24. **Commits:** `4e12ffc`, `c5d60e8`, `22ca74c`, `d099a1b`, `f069e84`, `45e0ffe`, `7c9f51d` (MT-21, PR #19); `288939a`, `e632fdc`, `9ae9ba4`, `05151af` (MT-22, PR #21); `a8ce62a`, `cf2ba9d`, `4b0fa38`, `ebd85e7` (MT-23, PR #22); `f83aa59`, `7e8e078`, `b745490` (MT-24, PR #23). Los PRs #21, #22 y #23 llegaron a `main` con el #26.

**Problema**
El job de CI ya levantaba PostgreSQL pero no había tests. Hacía falta un runner de integración que levante la app sin abrir el puerto, pegue contra una base real con el mismo esquema que RDS y funcione igual en local y en GitHub Actions. Sobre ese runner había que cubrir health y autenticación, el aislamiento entre viviendas y el flujo de tickets con S3 y Textract.

**Prompt / Herramienta**
Claude Code (v2.1.332) con Claude Opus 5.5. Los commits no llevan trailer de IA; el uso queda registrado en esta entrada.

La sesión empezó con un pedido de leer el proyecto completo. Después la IA leyó las cards de Jira en el navegador, con la consigna "NO MODIFIQUES NADA SOLO LEE". El prompt de implementación fue:

> "ahora yo necesito que implementemos mis cambios. vas a ver las tasks que tengo asignadas en jira. vas a hacer varios commits por card. para luego hacer la pr (basandote como modelo en las pr de mis compañeros). haces una pr por card, con varios commits cada una. [...] hace comentarios cuando sea justo y necesario. hace falta que te diga algo mas?"

A las preguntas de la IA, Martina respondió: commits en español (las cards los traían en inglés), ramas apiladas en vez de todas desde `main`, en MT-23 probar el comportamiento que la API ya tiene, y mostrarle cada PR antes de subirlo.

**Output de IA**
- Al cruzar las cards con el código, antes de programar, avisó que el PR del logger sacaba el guard `require.main === module` que necesitaba Supertest, y que la API no tenía ningún caso de vivienda ajena que devolviera el 403 que pedía MT-23.
- Runner (MT-21): `jest.config.js` con `globalSetup`, que crea la base de prueba si no existe y aplica `schema.sql`; `setupFilesAfterEnv`, que cierra el pool al terminar cada archivo; `--runInBand`; y una prueba de humo con Supertest para `GET /` y el formato del 404. Propuso PostgreSQL real desde el principio, sin mockear `pg`.
- Health y autenticación (MT-22): 200 y 503 de `/health`, registro, login con verificación de la firma del JWT y rutas protegidas. El 503 se simula con `jest.spyOn(pool, 'query')`.
- Vivienda (MT-23): dos usuarios con viviendas distintas; uno intenta listar, editar, borrar, pagar y revertir lo del otro, y al final se comprueba que los datos siguen intactos.
- Tickets (MT-24): credenciales ficticias y `TextractClient.prototype.send` simulado, así la suite nunca llama a AWS. Se verifican la URL prefirmada (host, `PutObject`, 300 s, key dentro de `tickets/<userId>/`), el comando enviado a Textract, la degradación si falla y el 403 con la key de otro usuario.
- Mientras escribía los tests de vivienda encontró un bug de seguridad en el código del backend: gastos y servicios aceptaban un `acuerdoId` de otra vivienda. Lo comprobó con un script aparte: un usuario creó un servicio con el acuerdo de otra vivienda (201), se copiaron los nombres de sus participantes y les llegó una notificación.

**Validación / Corrección humana**

Decisiones de Martina:
- **Orden de trabajo.** La IA había dejado MT-7 en quinto lugar. Martina le preguntó "estas haciendo las pr en el orden que corresponde?" y, al revisarlo, la IA encontró que MT-7 tenía prioridad High y que además iba a chocar con MT-21 en `app.js`. Se pasó a MT-21 → MT-7 → MT-22 → MT-23 → MT-24 → MT-25, con MT-7 apilada sobre MT-21.
- **404 en lugar de 403 en MT-23.** Se testeó la API como está, sin agregar endpoints: todas las rutas resuelven la vivienda desde el token, así que un recurso ajeno responde 404 y no revela que existe. La diferencia con el criterio quedó explicada en el test y en el PR.
- **Salida de los tests.** Martina vio un `console.error` en la suite de health y preguntó si estaba bien. Era el log esperado del caso 503, pero ensuciaba la salida. El test pasó a capturarlo y a verificar que se registre (`05151af`).
- **Bug de acuerdos.** La IA recomendaba solo anotarlo o corregirlo en un PR aparte. Martina eligió corregirlo en el mismo PR, en un commit separado. `4b0fa38` agrega `validarAcuerdoDeVivienda()` en los cuatro lugares que reciben un `acuerdoId` (crear y editar gasto, crear y editar servicio) y `ebd85e7` lo cubre con dos tests, que fallan con el código anterior y pasan con el fix.
- **Control antes de publicar.** Antes del primer push pidió la lista de lo que tenía que probar. Cada push y cada PR salieron con su OK, después de ver commits, tests y texto del PR.

Problemas que aparecieron al configurar el runner y cómo se resolvieron:
- `4e12ffc`: sin el guard `require.main === module` (que se había perdido en el PR del logger), `require('./app')` conectaba a la base, abría el puerto y arrancaba el cron. Se restauró.
- `22ca74c`: `uuid@14` se distribuye solo como ESM y Jest no puede cargarlo con `require`. Se reemplazó por `crypto.randomUUID`, que el resto del backend ya usaba, y se quitó la dependencia.
- `pdfjs-dist` v4 tiene el mismo problema. Como ningún test parsea PDFs, se reemplazó por un stub con `moduleNameMapper`.
- `d099a1b`: el listado de routers registrados se movió a `start()` para que no ensucie la salida de los tests.
- Protección contra borrar datos reales: fuera de CI, `globalSetup` falla si `DB_NAME` no contiene "test".

Integración a `main`: los PRs #20 a #24 se mergearon el 27/11 en sus ramas base y no en `main`, adonde solo llegó el #19. Martina pidió los PRs que faltaban. Se abrieron el #25 (recordatorios) y el #26 (tests), que entre los dos traían los 20 commits pendientes, sin código nuevo. Los mergeó Belén Pieroni; en GitHub no quedaron reviews formales.

Verificación: el CI corre `npm test` contra `postgres:16`. En el PR #26 pasaron los 51 tests de las cuatro tareas (5 suites) y hoy en `main` pasan 63 (7 suites), contando los de recordatorios y los del endpoint de error 500.

---

## 10. Estructura base del frontend: navegación, theme y balance

**Integrante:** Belén Pieroni. **Commits:** `4fc897b`, `12067dc`, `edf5f88`, `b889d8f`, `dc731be`, `0d2e2d6`, `a0f9600`.

**Problema**
La app Expo necesitaba una estructura que escalara a varios módulos (juntadas, vivienda, deudas, perfil): carpetas por responsabilidad, navegación por tabs, colores centralizados y una pantalla de balance que explicara cómo se llega a cada monto.

**Prompt / Herramienta**
Claude Code. Prompt: Belén le pidió las pantallas de la app (navegación base con tabs, Home, módulo de juntadas y balance), una por vez, a medida que armaba cada módulo.

**Output de IA**
Las pantallas en React Native con Expo, cada una con su estructura y sus estilos, montadas sobre la estructura `app/navigation`, `app/screens`, `app/utils` y `app/theme`.

Lo commiteado: colores globales en `app/theme/colors.js`. `AppNavigator` con tabs y pantallas placeholder. Home con balance, módulos y actividad reciente. Módulo de juntadas. Detalle del cálculo en `BalanceScreen`.

**Validación / Corrección humana**
- La IA generó la base de cada pantalla, pero la forma final la decidió Belén. Con criterio de diseño ajustó la disposición, los estilos y la jerarquía visual de lo que proponía la IA, hasta que cada pantalla quedó como la quería.
- Cada cambio se probó en Expo Go, en el dispositivo, antes de commitear. Por eso el historial avanza pantalla por pantalla: primero la navegación con placeholders (`b889d8f`), después la Home hardcodeada completa (`dc731be`), el módulo de juntadas (`0d2e2d6`) y por último el detalle del cálculo en el balance (`a0f9600`).
- Los colores se centralizaron en `app/theme/colors.js` (`12067dc`) en vez de repetirse en cada pantalla. Ese theme se mantuvo y hoy lo importan 25 archivos de `app/`.
- El cálculo de balances empezó en el front (`app/utils/calcularBalances.js`) y se movió al backend en `ee76ae4` (Ivo Balduzzi), con lo que el front quedó solo para mostrar.

---

## 11. Endpoint controlado de error 500 para la demo de observabilidad

**Integrante:** Belén Pieroni. **Tarea:** MT-30 (TASK-26). **Commit:** `a269ba6` (PR #27).

**Problema**
Para la demo de observabilidad hacía falta provocar un error 500 real en producción, a demanda, para mostrar el evento en CloudWatch Logs (con su `requestId`) y hacer saltar la alarma de 5xx. El endpoint no podía quedar abierto a cualquiera ni dejar el token en los logs.

**Prompt / Herramienta**
Claude Code en VS Code con Claude Opus 5.5. Prompt: el criterio de aceptación de MT-30 (ruta `GET /api/debug/error-500` protegida con header secreto o variable de entorno, que devuelva 500, registre el `requestId` y dispare la alarma), con estas condiciones: comparar el token con `crypto.timingSafeEqual`, endpoint desactivado si no hay variable, tests con Jest + Supertest y proponer opciones para pasar el token a la Task Definition antes de implementarlo. En ese momento Belén no tenía acceso a la cuenta de AWS, así que la IA tenía prohibido correr `cdk diff`, `cdk deploy` o la AWS CLI; solo `cdk synth`.

**Output de IA**
La IA investigó el backend y propuso, antes de tocar código:
- Un router `src/routes/debug.js` montado en `/api/debug`, después de `requestLogger` para tener `req.id` y `req.log`.
- Responder 404 tanto sin variable como con token inválido (en vez de 403), cediendo a `notFound` para que la respuesta sea idéntica a la de una ruta inexistente y no revele que el endpoint existe.
- Comparar los SHA-256 de ambos tokens con `timingSafeEqual`, para que los buffers tengan siempre el mismo largo y no se filtre la longitud.
- Con token válido, un `req.log.error` propio con el mensaje `'[debug] Error 500 simulado'` y después `next(err)`.
- Para la Task Definition, tres opciones: (A) secreto nuevo `mitimiti/debug` generado por CDK, (B) agregar la clave a `mitimiti/app` y (C) variable en texto plano. Recomendó A y descartó B porque cambiar el `secretStringTemplate` de `mitimiti/app` regenera el secreto entero (nuevo `JWT_SECRET` y claves de Firebase vacías).

**Validación / Corrección humana**
Belén aprobó la propuesta con estos ajustes:
- Pidió verificar si `requestLogger` loguea headers antes de agregar `redact` para `x-debug-token`. La IA confirmó que no: solo registra ruta, método, status, tiempo y `userId`, y el `errorHandler` registra `err.message` y la ruta. El token nunca llega al log, así que no se cambió `redact`.
- Quitó el `req.log.error` aparte: el error se crea con el mensaje `'[debug] Error 500 simulado'` y `simulado = true`, y lo loguea el `errorHandler` existente. Así hay un solo camino de logueo de errores.
- Pidió que los tests de 404 comprueben que el body es idéntico al de `notFound` y sumó un caso con token incorrecto de distinto largo.
- Eligió la opción A con `excludePunctuation: true` y largo 32.
- Pidió agregar la variable a `docker-compose.yml` y una sección "Demo de observabilidad" en el README con `get-secret-value`, un loop de `curl` y una consulta de Logs Insights por `requestId`.
- Verificación local: `npm test` pasa 7/7 tests, incluidos los 5 nuevos del endpoint. `cdk synth` genera el secreto `mitimiti/debug` y la Task Definition lo referencia como `DEBUG_ERROR_TOKEN`.
- Verificación en AWS (28/11), después de desplegar `SecretsStack` y `EcsStack`: sin token y con token incorrecto responde 404, y con el token válido responde 500. El `requestId` de la prueba aparece en `/mitimiti/ecs/backend` en dos eventos (`Unhandled error` con el mensaje simulado y `Request failed` con `statusCode: 500`). Un `/health` cada 5 s durante el rolling update dio 240/240 respuestas 200. Más tarde, 8 llamadas seguidas dispararon la alarma de 5xx (entrada 13).

---

## 12. Log groups de CloudWatch con retención de 30 días

**Integrante:** Belén Pieroni. **Tarea:** MT-27 (TASK-23). **Commit:** nota en `infra/README.md` dentro de `ff7a23c` (PR #29). La rama `infra/cloudwatch-logs` (`b625ddb`) se cerró sin mergear.

**Problema**
El criterio de aceptación pedía log groups `/mitimiti/api` y `/mitimiti/job` con 30 días de retención, para la API en ECS y para el job de recordatorios.

**Prompt / Herramienta**
Claude Code en VS Code con Claude Opus 5.5. Prompt: el criterio de aceptación de MT-27, con la consigna de investigar primero el proyecto CDK (stacks, Task Definitions, logging actual, que Pino escriba a stdout) y esperar el OK antes de modificar archivos.

**Output de IA**
- Encontró que `EcsStack` ya creaba `/mitimiti/ecs/backend` con 30 días de retención y que Pino escribe a stdout.
- Su primera versión renombraba el log group de la API a `/mitimiti/api`, como pedía el criterio.
- Después propuso una Task Definition propia para el job en `EcsStack`, con logging a `/mitimiti/job`.

**Validación / Corrección humana**
- Belén detectó que el cambio **reemplazaba** `/mitimiti/ecs/backend`: CloudFormation lo hubiera borrado con sus logs, y además rompía lo que ya usaban Ivo y el README. Pidió mantener el nombre existente para la API. La diferencia con el criterio quedó documentada en el README.
- Para el job definió 256 CPU / 512 MB, que el contenedor siguiera llamándose `backend` con un comentario que explicara la dependencia con `RemindersStack`, y que no se tocara ese stack en el PR.
- No apiló ramas: cada tarea salió de `main` por separado.
- Cuando MT-32 migró el job a una Lambda que crea su propio `/mitimiti/job` (30 días, en `RemindersStack`), la Task Definition del job dejó de tener sentido. Belén decidió cerrar `infra/cloudwatch-logs` sin mergear y llevar solo la aclaración del log group de la API al README.
- Verificación en AWS: `/mitimiti/ecs/backend` y `/mitimiti/job` existen con 30 días de retención, y los eventos JSON de la API se consultan en Logs Insights por `requestId`.

---

## 13. Alarmas de CloudWatch y notificaciones por SNS

**Integrante:** Belén Pieroni. **Tarea:** MT-29. **Commit:** `387d35b` (PR #30).

**Problema**
El equipo necesitaba enterarse por mail cuando la API devuelve errores, se pone lenta o se cae, cuando ECS o RDS se saturan y cuando falla el job de recordatorios, sin alertas falsas en cada deploy o en cada ticket que tarda en analizarse.

**Prompt / Herramienta**
Claude Code en VS Code con Claude Opus 5.5. Prompt: proponer 6 alarmas antes de implementarlas, con métrica, umbral, período y tratamiento de datos faltantes, y un topic SNS con el mail del equipo sin escribirlo en el código.

**Output de IA**
- `ObservabilityStack` con el topic `mitimiti-alarmas`, acción de ALARM y de OK en cada alarma, y el mail por contexto (`-c alarmEmail`) o por la variable `ALARM_EMAIL`. Sin mail, el synth muestra un warning en vez de fallar, así CI sigue andando.
- 6 alarmas: 5xx, latencia p95, hosts sanos, CPU de ECS, CPU de RDS y almacenamiento libre de RDS. Dejó dos opciones para que decidiera Belén: si la de 5xx contaba errores o usaba porcentaje, y si la de API caída usaba `RunningTaskCount` o `HealthyHostCount`.
- Para la latencia propuso 5 s sostenidos en 3 períodos de 5 min. El OCR puede tardar hasta 60 s, así que el control está en exigir 15 minutos seguidos, no en el valor del umbral.

**Validación / Corrección humana**
- Belén definió la de 5xx por conteo (≥ 5 en 1 minuto) y la de API caída con `HealthyHostCount` < 1 en 2 de 2 minutos. Descartó < 2 porque el rolling update al 50 % la dispararía en cada deploy.
- Pidió que las de CPU evaluaran varios períodos y que el README mostrara bien visible el comando de deploy con el mail.
- Pidió una séptima alarma: errores de la Lambda `mitimiti-reminders`, ≥ 1 en 5 minutos. También pidió confirmar que la línea de deprecación de `punycode`, que Lambda marca como `ERROR`, no cuenta en la métrica. La IA lo verificó con datos reales: esa corrida tuvo Invocations = 1 y Errors = 0. Propuso armar la métrica por nombre de función para no crear un export en `RemindersStack`, que la otra sesión ya había desplegado.
- Pidió que `alarmEmail` aceptara varios mails separados por coma, con la aclaración en el README de que en PowerShell el valor va entre comillas. La IA sumó que se descarten los repetidos (un mail repetido rompe el synth) y lo probó con dos mails de prueba.
- Antes del deploy, Belén exigió confirmar en el `cdk diff` que en `AlbStack`, `EcsStack` y `RdsStack` solo se agregaban outputs (los exports que consume el stack), sin tocar recursos.
- Verificación en AWS (28/11): se crearon 5 suscripciones. Prueba: 8 llamadas al endpoint de MT-30 a las 18:31; la alarma pasó a ALARM a las 18:34, el mail le llegó a Belén y volvió a OK a las 18:40 con su mail.

---

## 14. Dashboard de salud `MitiMiti-Salud`

**Integrante:** Belén Pieroni. **Tarea:** MT-28. **Commit:** `a72b36f` (PR #31).

**Problema**
Para la defensa hacía falta una sola pantalla con el estado del sistema: alarmas, API, backend, base de datos, OCR y notificaciones.

**Prompt / Herramienta**
Claude Code en VS Code con Claude Opus 5.5. Prompt: dashboard de 6 filas (estado de alarmas, ALB, ECS, RDS, Textract con `Operation=AnalyzeExpense` y notificaciones con las métricas de la Lambda), más un filtro de métricas sobre `/mitimiti/job` si el job logea los envíos. Si el log es texto plano, alcanzaba con un filtro de texto, sin pasarlo a Pino.

**Output de IA**
- Revisó el código del job: los envíos se logean como `[cron] Recordatorio de servicio/gasto enviado para: ...` y los fallos de push como `[push] Error ...`. Propuso dos filtros (`RecordatoriosEnviados` y `ErroresPush`, en el namespace `MitiMiti`) y probó los patrones con `aws logs test-metric-filter` contra líneas de ejemplo, incluida la de `punycode`, que no matchea.
- Comprobó con `list-metrics` que Textract todavía no tenía métricas en la cuenta, porque nunca se había analizado un ticket en AWS.
- Armó el dashboard en `lib/health-dashboard.ts`, dentro de `ObservabilityStack`, con los umbrales de las alarmas como líneas horizontales. La Lambda, Textract y el log group se referencian por nombre para no crear exports.
- Advirtió que desplegar `ObservabilityStack` sin los mails borraría las suscripciones, y lo dejó documentado.

**Validación / Corrección humana**
- Belén pidió desplegar siempre con el `-c` explícito, aunque configuró `ALARM_EMAIL` como variable de entorno, y confirmar antes de cada deploy que el diff no mostrara ningún `[-] AWS::SNS::Subscription`.
- Verificación en AWS: el diff solo agregó el dashboard, los 2 filtros y el output `DashboardUrl`. Con `get-metric-data` se comprobó qué widgets ya tenían datos (alarmas, ALB con el pico de 5xx de la prueba, ECS, RDS y la corrida de la Lambda con el rango en 1 semana). Textract y los envíos de recordatorios quedan vacíos hasta el ensayo.

---

## 15. Deploy de la app en AWS y rol de OIDC con el formato inmutable del `sub`

**Integrante:** Belén Pieroni. **Commit:** `ff7a23c` (PR #29).

**Problema**
Había que desplegar toda la app en la cuenta del equipo sin romper los stacks base que ya estaban en uso (VPC, secretos, RDS y migración) y dejar funcionando el deploy continuo desde GitHub Actions.

**Prompt / Herramienta**
Claude Code en VS Code con Claude Opus 5.5, con acceso de Belén a la AWS CLI. Belén fijó las reglas antes de empezar:
- Comandos de solo lectura y `cdk synth`/`cdk diff`: libres.
- Antes de cada `cdk deploy`: diff del stack, resumen y OK explícito para ese deploy puntual. En los stacks con cambios de IAM, además, la lista de roles y permisos.
- Si un diff reemplaza o borra algo de VpcStack, SecretsStack, RdsStack o DbMigrationStack, frenar. Nunca `destroy` de esos stacks ni `cdk bootstrap`.
- Desplegar solo desde `main` actualizado, nada desde ramas sin mergear. Push y PRs solo con su OK.

**Output de IA**
- Desplegó en el orden del README, stack por stack con `--exclusively`, mostrando el diff y el costo aproximado de cada fase.
- La primera corrida del CD falló con `Not authorized to perform sts:AssumeRoleWithWebIdentity`. La IA buscó el evento en CloudTrail y encontró que el repo usa el formato inmutable del claim `sub` (`repo:<owner>@<ownerId>/<repo>@<repoId>:ref:...`), mientras que el rol esperaba el formato clásico. Propuso agregar los IDs numéricos a `config.ts` y armar el `sub` con ellos.

**Validación / Corrección humana**
- Belén aprobó cada deploy por separado y excluyó explícitamente `RemindersStack` de la primera fase, porque MT-32 lo estaba resolviendo otra sesión.
- Ella misma cargó la variable `AWS_DEPLOY_ROLE_ARN` en GitHub.
- El arreglo del OIDC fue por PR y se desplegó recién después del merge.
- Verificación: después del deploy de `GithubOidcStack`, el workflow de CD corrió bien a mano y después solo en cada merge a `main`. En los rolling updates, `/health` respondió 200 en todos los chequeos (por ejemplo 240/240), sin cortes.

---

## 16. Job de recordatorios independiente y regla de EventBridge cada 48 hs

**Integrante:** Martina Lopez. **Tareas:** MT-7 y MT-25. **Commits:** `88d590b`, `dbbc37e`, `1221ec6`, `62c2d96`, `7ef812b`, `392994d` (MT-7, PR #20); `2c52a5a`, `e478b49`, `67f6887` (MT-25, PR #24). Los dos llegaron a `main` con el PR #25. **Cambio posterior:** `e885304` (MT-32, PR #28, Belén Pieroni).

**Problema**
El cron de recordatorios (entrada 2) vivía dentro de `app.js`. Con dos réplicas en ECS corría dos veces y podía mandar cada aviso por duplicado. Había que sacarlo a un script que haga una pasada y termine, y dispararlo una sola vez desde AWS.

**Prompt / Herramienta**
La misma sesión de Claude Code con Claude Opus 5.5 que la entrada 9, con el mismo prompt: implementar las cards de Jira, un PR por card y mostrar cada uno antes de subirlo. MT-7 pedía `src/jobs/reminders.js` con `process.exit(0)` y MT-25, una regla de EventBridge con `rate(48h)` que lanzara una tarea Fargate con ese script.

**Output de IA**
- `ejecutarRecordatorios()` en `cronService.js`, que agrupa los tres chequeos y usan tanto el cron como el script nuevo.
- `REMINDERS_CRON_ENABLED=false` para apagar el cron embebido. Por defecto sigue activo, así en local no cambia nada.
- `RemindersStack`: regla `mitimiti-reminders` cada 48 hs que lanzaba una tarea efímera de Fargate con la Task Definition del backend y el comando sobrescrito, en subredes privadas y con 2 reintentos durante una hora. El rol de EventBridge solo podía hacer `ecs:RunTask` sobre esa Task Definition en el cluster y pasar sus dos roles.
- Pruebas de integración del job: genera el aviso de un servicio que vence en 3 días, no lo duplica si corre dos veces el mismo día y sale con el código correcto.

**Validación / Corrección humana**
- **Falla escondida (la encontró la IA al probar el script).** La primera versión terminaba con 0 aunque la base estuviera caída, porque los chequeos de `cronService` atrapan sus propios errores. Se agregó un `SELECT 1` inicial: ahora sale con 1. Está cubierto por un test.
- **Bug de zona horaria que ya existía (lo detectó el test nuevo).** `new Date('YYYY-MM-DD')` se interpreta como medianoche UTC, y en Argentina cae el día anterior: un servicio que vencía en 3 días se calculaba como 2 y el primer aviso no se enviaba. Se comprobó con las dos zonas horarias y se corrigió en un commit aparte (`62c2d96`). En ECS no se notaba porque el contenedor corre en UTC.
- Martina cambió el orden para que MT-7 fuera antes (entrada 9) y aprobó por separado el push de cada PR, después de ver los commits, la verificación y el texto.
- Verificación: las pruebas pasaron en local y en el CI. El stack se revisó sobre el CloudFormation generado (regla, target, permisos y variable de la Task Definition). En la máquina de Martina, `cdk synth` se quedaba sin memoria; se sintetizó con `--transpile-only`, con los tipos verificados por `tsc`, y la alternativa quedó en `infra/README.md`. En esa sesión no se desplegó ni se probó la tarea Fargate en AWS.
- **Qué quedó vigente.** MT-32 (`e885304`) reemplazó la tarea Fargate por la Lambda `mitimiti-reminders`. Se mantienen la regla cada 48 hs, los reintentos, `ejecutarRecordatorios()`, el script para correrlo en local y `REMINDERS_CRON_ENABLED=false` en ECS. Como Lambda también corre en UTC, MT-32 además calcula las fechas en `America/Argentina/Buenos_Aires` de forma explícita.
