import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';

export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('FeltList Agent API')
    .setDescription('Agentic playlist generation API built with NestJS, LangGraph and Gemini.')
    .setVersion('0.1.0')
    .addTag('health', 'Service health and version checks')
    .addTag('playlists', 'Generate verified playlists from mood or context prompts')
    .build();

  return SwaggerModule.createDocument(app, config);
}

export function setupSwagger(app: INestApplication): void {
  const document = buildOpenApiDocument(app);
  SwaggerModule.setup('docs', app, document);
}
