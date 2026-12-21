-- Spec 0029 (child 0005): dismissing a failed retirement request cancels it, so the truck is free again
ALTER TYPE "RetirementStatus" ADD VALUE 'CANCELLED';
