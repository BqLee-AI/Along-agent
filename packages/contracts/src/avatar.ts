import { z } from 'zod';

export const AvatarDataUrlSchema = z
  .string()
  .max(65_536)
  .regex(
    /^data:image\/jpeg;base64,\/9j\/(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
  );
