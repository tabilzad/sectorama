import { useId, type InputHTMLAttributes } from 'react';

interface FormInputProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  extraClassName?: string;
}

export function FormInput({ label, extraClassName = '', className, id, ...props }: FormInputProps) {
  // Ties the label to the field, so clicking it focuses the field and screen
  // readers announce the label rather than the placeholder.
  const autoId  = useId();
  const inputId = id ?? autoId;
  const inputClass = className ??
    `w-full bg-surface-200 border border-surface-300 rounded-lg px-3 py-2 text-sm text-gray-200
     placeholder-gray-600 focus:outline-none focus:border-accent ${extraClassName}`;
  return (
    <div>
      {label && <label htmlFor={inputId} className="block text-xs text-gray-500 mb-1">{label}</label>}
      <input id={inputId} className={inputClass} {...props} />
    </div>
  );
}
