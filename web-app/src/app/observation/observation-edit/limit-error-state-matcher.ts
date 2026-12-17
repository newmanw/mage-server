import { inject } from '@angular/core';
import { ErrorStateMatcher } from '@angular/material/core';

/**
 * Puts the form field in its error state as soon as the entry has one of the given errors, such as going over a
 * limit, while the user is still typing. Other errors, such as `required`, still wait until the field is touched.
 * Call it from an injection context, such as a field initializer.
 */
export function limitErrorStateMatcher(...errors: string[]): ErrorStateMatcher {
  const defaultMatcher = inject(ErrorStateMatcher)
  return {
    isErrorState: (control, form) =>
      errors.some(error => control?.hasError(error)) || defaultMatcher.isErrorState(control, form)
  }
}
