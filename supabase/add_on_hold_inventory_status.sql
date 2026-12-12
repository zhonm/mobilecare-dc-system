-- Add 'on_hold' status to inventory_status enum for CTS parts in transit from sites to DC
ALTER TYPE public.inventory_status ADD VALUE IF NOT EXISTS 'on_hold';
