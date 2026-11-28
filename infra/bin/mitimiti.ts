#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { config } from '../lib/config';
import { VpcStack } from '../lib/vpc-stack';
import { SecretsStack } from '../lib/secrets-stack';
import { RdsStack } from '../lib/rds-stack';
import { DbMigrationStack } from '../lib/db-migration-stack';
import { EcrStack } from '../lib/ecr-stack';
import { EcsStack } from '../lib/ecs-stack';
import { AlbStack } from '../lib/alb-stack';
import { GithubOidcStack } from '../lib/github-oidc-stack';
import { S3Stack } from '../lib/s3-stack';
import { RemindersStack } from '../lib/reminders-stack';
import { ObservabilityStack } from '../lib/observability-stack';

const app = new cdk.App();

// Cuenta y región salen del perfil de AWS CLI con el que se ejecuta cdk.
export const env: cdk.Environment = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? config.defaultRegion,
};

cdk.Tags.of(app).add('Project', 'MitiMiti');
cdk.Tags.of(app).add('ManagedBy', 'CDK');

export const network = new VpcStack(app, 'VpcStack', { env });

export const secrets = new SecretsStack(app, 'SecretsStack', { env });

export const database = new RdsStack(app, 'RdsStack', {
  env,
  vpc: network.vpc,
  rdsSecurityGroup: network.rdsSecurityGroup,
});

new DbMigrationStack(app, 'DbMigrationStack', {
  env,
  vpc: network.vpc,
  rdsSecurityGroup: network.rdsSecurityGroup,
  dbSecret: database.dbSecret,
});

export const registry = new EcrStack(app, 'EcrStack', { env });

export const edge = new AlbStack(app, 'AlbStack', {
  env,
  vpc: network.vpc,
  albSecurityGroup: network.albSecurityGroup,
});

export const storage = new S3Stack(app, 'S3Stack', { env });

export const compute = new EcsStack(app, 'EcsStack', {
  env,
  vpc: network.vpc,
  ecsSecurityGroup: network.ecsSecurityGroup,
  repository: registry.repository,
  appSecret: secrets.appSecret,
  dbSecret: database.dbSecret,
  debugSecret: secrets.debugSecret,
  targetGroup: edge.targetGroup,
});

// Permisos mínimos de S3 para el backend (generación de URLs prefirmadas y lectura para Textract)
storage.bucket.grantReadWrite(compute.taskRole);

// Permiso para que el backend pueda invocar Textract AnalyzeExpense sobre los tickets
compute.taskRole.addToPrincipalPolicy(
  new iam.PolicyStatement({
    actions: ['textract:AnalyzeExpense'],
    resources: ['*'],
  })
);

// Pasamos el nombre del bucket como variable de entorno al contenedor de ECS
compute.container.addEnvironment('AWS_BUCKET_NAME', storage.bucket.bucketName);

// No depende de EcsStack: la Lambda solo necesita la VPC, llegar a RDS y el secreto mitimiti/db.
new RemindersStack(app, 'RemindersStack', {
  env,
  vpc: network.vpc,
  rdsSecurityGroup: network.rdsSecurityGroup,
  dbSecret: database.dbSecret,
});

// Alarmas y alertas por mail. Solo consume recursos de otros stacks; nadie depende de él.
export const observability = new ObservabilityStack(app, 'ObservabilityStack', {
  env,
  targetGroup: edge.targetGroup,
  service: compute.service,
  dbInstance: database.instance,
});

new GithubOidcStack(app, 'GithubOidcStack', {
  env,
  repository: registry.repository,
});

app.synth();