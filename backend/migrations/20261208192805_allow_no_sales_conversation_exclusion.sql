-- A completed analysis that establishes no sales conversation is automatically
-- excluded through the existing closed exclusion vocabulary.
do $$
begin
  alter table public.fathom_calls drop constraint if exists fathom_calls_exclusion_reason_check;
  alter table public.fathom_calls
    add constraint fathom_calls_exclusion_reason_check
    check (exclusion_reason is null or exclusion_reason in (
      'compromised_file',
      'source_disconnected',
      'classifier_recording_stub',
      'classifier_no_prospect_internal_staff',
      'classifier_reviewing_a_recorded_call',
      'classifier_training_or_roleplay',
      'classifier_no_sales_conversation'
    ));
end $$;
