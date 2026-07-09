import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { NestExpressApplication } from '@nestjs/platform-express';
import {
  getBackendPort,
  getFrontendOrigins,
  getStorageDir,
} from './videos/video-config';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  app.enableCors({
    origin: getFrontendOrigins(),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    credentials: true,
  });

  app.useStaticAssets(getStorageDir(), {
    prefix: '/media/',
  });

  await app.listen(getBackendPort());
}

bootstrap();
