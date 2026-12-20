"""add pre_feeling and ai_plan to training_session

Revision ID: a9c1e3f5b7d9
Revises: f8a2c4d6e0b1
Create Date: 2026-12-20 04:10:00.000000
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'a9c1e3f5b7d9'
down_revision: Union[str, None] = 'f8a2c4d6e0b1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('training_session', sa.Column('pre_feeling', sa.Integer(), nullable=True))
    op.add_column('training_session', sa.Column('ai_plan', sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column('training_session', 'ai_plan')
    op.drop_column('training_session', 'pre_feeling')
