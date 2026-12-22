declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type * as React from 'react';

  export const Button: React.FC<any>;
  export const Modal: React.FC<any>;
  export const Switch: React.FC<any>;
  export const Tag: React.FC<any>;
}

declare module '@deepseek-ai/dsh-client-ui-primitives/client' {
  export * from '@deepseek-ai/dsh-client-ui-primitives';
}
