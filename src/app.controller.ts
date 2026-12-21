import { Controller, Get } from '@nestjs/common';

export interface ServiceInfo {
  service: string;
  status: 'ok';
}

@Controller()
export class AppController {
  @Get()
  getInfo(): ServiceInfo {
    return {
      service: 'feltlist-agent',
      status: 'ok',
    };
  }
}
