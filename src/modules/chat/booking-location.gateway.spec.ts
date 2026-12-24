import { BadRequestException } from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import { ChatGateway } from './chat.gateway';
import { InternalChatController } from './internal-chat.controller';

describe('Booking-scoped live location Socket.IO authorization & relay', () => {
  const makeGateway = (booking: any) => {
    const prisma = {
      customerBooking: { findUnique: jest.fn().mockResolvedValue(booking) },
    };
    const emit = jest.fn();
    const gw = new ChatGateway({} as any, {} as any, prisma as any);
    (gw as any).server = { to: jest.fn(() => ({ emit })) };
    return { gw, prisma, emit };
  };

  it('rejects unrelated customer from joining another booking location room', async () => {
    const { gw } = makeGateway({ id: 'b1', customerId: 'cust_owner', companionId: 'comp_1', status: 'active' });
    const client: any = { data: { user: { id: 'cust_intruder', role: 'customer' } }, join: jest.fn(), leave: jest.fn() };
    await expect(gw.handleJoinBookingLocation({ bookingId: 'b1' }, client)).rejects.toBeInstanceOf(WsException);
    expect(client.join).not.toHaveBeenCalled();
  });

  it('rejects joining location room when booking is completed or cancelled', async () => {
    const { gw } = makeGateway({ id: 'b2', customerId: 'cust_owner', companionId: 'comp_1', status: 'completed' });
    const client: any = { data: { user: { id: 'cust_owner', role: 'customer' } }, join: jest.fn(), leave: jest.fn() };
    await expect(gw.handleJoinBookingLocation({ bookingId: 'b2' }, client)).rejects.toBeInstanceOf(WsException);
    expect(client.join).not.toHaveBeenCalled();
  });

  it('allows assigned customer to join active booking location room and relays updates/stop cleanly', async () => {
    const { gw, emit } = makeGateway({ id: 'b3', customerId: 'cust_owner', companionId: 'comp_1', status: 'active' });
    const client: any = { data: { user: { id: 'cust_owner', role: 'customer' } }, join: jest.fn(), leave: jest.fn() };
    const joined = await gw.handleJoinBookingLocation({ bookingId: 'b3' }, client);
    expect(joined).toEqual({ event: 'joined_booking_location', bookingId: 'b3', room: 'booking_loc_b3' });
    expect(client.join).toHaveBeenCalledWith('booking_loc_b3');

    const ctrl = new InternalChatController({} as any, gw);
    expect(() => ctrl.relayBookingLocation({ bookingId: 'b3', latitude: 999, longitude: 77 })).toThrow(BadRequestException);

    expect(ctrl.relayBookingLocation({ bookingId: 'b3', userType: 'COMPANION', latitude: 28.6315, longitude: 77.2167, accuracy: 12 })).toEqual({ relayed: true, active: true });
    expect(emit).toHaveBeenCalledWith('booking_location_updated', expect.objectContaining({ bookingId: 'b3', latitude: 28.6315, longitude: 77.2167, accuracy: 12 }));

    expect(ctrl.relayBookingLocation({ bookingId: 'b3', stopped: true, reason: 'session_completed' })).toEqual({ relayed: true, active: false });
    expect(emit).toHaveBeenCalledWith('booking_location_stopped', expect.objectContaining({ bookingId: 'b3', active: false, reason: 'session_completed' }));
  });
});
