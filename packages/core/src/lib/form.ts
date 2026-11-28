import type {
  FieldValues,
  Path,
  PathValue,
  UseFormSetValue,
} from "react-hook-form";

/**
 * Sets each field of `patch` as the person's own edit, for field groups that
 * report their changes as a patch of the form's values.
 */
export function setFields<T extends FieldValues>(
  setValue: UseFormSetValue<T>,
  patch: Partial<T>
) {
  for (const [key, value] of Object.entries(patch)) {
    // SAFETY: the patch's keys are fields of T, each with that field's value.
    setValue(key as Path<T>, value as PathValue<T, Path<T>>, {
      shouldDirty: true,
      shouldValidate: true,
    });
  }
}
