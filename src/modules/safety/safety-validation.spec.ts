import { ValidationPipe } from '@nestjs/common';
import {
  CreateIncidentReportDto,
  CreateTrustedContactDto,
  TriggerSosDto,
} from './dto/safety.dto';
import {
  CreateSupportTicketDto,
  ReplySupportTicketDto,
  SupportFaqQueryDto,
} from '../support/dto/support.dto';

describe('Safety & Support DTO validation pipe', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  it('rejects empty incident report body with 400 validation error instead of reaching Prisma', async () => {
    await expect(
      pipe.transform({}, { type: 'body', metatype: CreateIncidentReportDto }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects unknown fields on SOS and trusted contact DTOs', async () => {
    await expect(
      pipe.transform({ unknownField: 'x' }, { type: 'body', metatype: TriggerSosDto }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      pipe.transform({ name: 'Mom' }, { type: 'body', metatype: CreateTrustedContactDto }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('validates support ticket creation, replies, and FAQ queries cleanly', async () => {
    await expect(
      pipe.transform({}, { type: 'body', metatype: CreateSupportTicketDto }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      pipe.transform({}, { type: 'body', metatype: ReplySupportTicketDto }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      pipe.transform(
        { search: 'refund', categoryId: 'cat-1' },
        { type: 'query', metatype: SupportFaqQueryDto },
      ),
    ).resolves.toMatchObject({ search: 'refund', categoryId: 'cat-1' });
  });
});
