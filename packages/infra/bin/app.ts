import * as cdk from 'aws-cdk-lib';
import { GradeStack } from '../lib/stack.ts';

// Deploy with the ross-deploy profile (never the root key):
//   AWS_PROFILE=ross-deploy npm -w @grade/infra run diff
//   AWS_PROFILE=ross-deploy npm -w @grade/infra run deploy

const app = new cdk.App();
new GradeStack(app, 'Grade', {
  env: { account: '610450925177', region: 'us-east-2' },
  domain: 'grade.rossprogram.org',
  zoneName: 'rossprogram.org',
  mailFrom: 'Ross Program <no-reply@rossprogram.org>',
  // rossprogram.org is verified with production access in us-east-1.
  sesRegion: 'us-east-1',
  sesIdentity: 'rossprogram.org',
  description: 'grade.rossprogram.org: web host, database, files, TeX compile',
});
