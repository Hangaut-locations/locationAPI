import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  type RawBodyRequest,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { PedxoService, PedxoWebhookEvent } from '../pedxo/pedxo.service';
import { BookingsService } from './bookings.service';
import { CheckInDto } from './dto/check-in.dto';
import { CreatePartyBookingDto } from './dto/create-party-booking.dto';
import { CreatePropertyBookingDto } from './dto/create-property-booking.dto';
import { UpdateBookingStatusDto } from './dto/update-booking-status.dto';

interface AuthenticatedRequest extends Request {
  user: { _id: string };
}

@ApiTags('bookings')
@ApiBearerAuth()
@Controller('bookings')
export class BookingsController {
  constructor(
    private bookingsService: BookingsService,
    private pedxoService: PedxoService,
  ) {}

  @Post('pedxo/webhook')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Receive signed Pedxo checkout lifecycle webhooks',
  })
  async pedxoWebhook(@Req() request: RawBodyRequest<Request>) {
    const rawBody = request.rawBody;
    const signature = request.header('pedxo-signature');
    if (
      !rawBody ||
      !this.pedxoService.verifyWebhookSignature(rawBody, signature)
    ) {
      throw new UnauthorizedException('Invalid Pedxo webhook signature');
    }

    let event: PedxoWebhookEvent;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as PedxoWebhookEvent;
    } catch {
      throw new BadRequestException('Invalid webhook JSON payload');
    }

    if (
      !event ||
      typeof event.type !== 'string' ||
      !event.data ||
      typeof event.data.id !== 'string'
    ) {
      throw new BadRequestException('Malformed Pedxo webhook payload');
    }

    await this.bookingsService.handlePedxoWebhook(event);
    return { received: true };
  }

  @Post('parties')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary:
      'Book a party. Paid bookings hold spots and return a Pedxo checkout_url; free bookings confirm straight away or wait for the host',
  })
  bookParty(
    @Req() request: AuthenticatedRequest,
    @Body() bookingData: CreatePartyBookingDto,
  ) {
    return this.bookingsService.bookParty(request.user._id, bookingData);
  }

  @Post('properties')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary:
      'Book a property. Paid bookings hold dates and return a Pedxo checkout_url; free bookings confirm straight away or wait for the host',
  })
  bookProperty(
    @Req() request: AuthenticatedRequest,
    @Body() bookingData: CreatePropertyBookingDto,
  ) {
    return this.bookingsService.bookProperty(request.user._id, bookingData);
  }

  @Get(':kind/:id/payment-status')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary: 'Poll and reconcile Pedxo checkout payment status for a booking',
  })
  paymentStatus(
    @Req() request: AuthenticatedRequest,
    @Param('kind') kind: string,
    @Param('id') bookingId: string,
  ) {
    return this.bookingsService.getPaymentStatus(
      request.user._id,
      kind,
      bookingId,
    );
  }

  @Post(':kind/:id/checkout')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary: 'Resume an active checkout or retry an expired/failed checkout',
  })
  retryCheckout(
    @Req() request: AuthenticatedRequest,
    @Param('kind') kind: string,
    @Param('id') bookingId: string,
  ) {
    return this.bookingsService.retryCheckout(
      request.user._id,
      kind,
      bookingId,
    );
  }

  @Get('trips')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Party and property bookings I made as a guest' })
  trips(@Req() request: AuthenticatedRequest) {
    return this.bookingsService.trips(request.user._id);
  }

  @Get('reservations')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Bookings guests made on my listings' })
  reservations(@Req() request: AuthenticatedRequest) {
    return this.bookingsService.reservations(request.user._id);
  }

  @Post('check-in')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary:
      'Host checks a guest in with their code, for parties and homes. Each code works once, a second try says who already used it',
  })
  checkIn(@Req() request: AuthenticatedRequest, @Body() { code }: CheckInDto) {
    return this.bookingsService.checkIn(request.user._id, code);
  }

  @Post('parties/check-in')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Same as check-in, kept for the old site' })
  checkInParty(
    @Req() request: AuthenticatedRequest,
    @Body() { code }: CheckInDto,
  ) {
    return this.bookingsService.checkIn(request.user._id, code);
  }

  @Get('properties/:id/guests')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary: "Host's guest list for one home booking, with who has checked in",
  })
  homeGuests(
    @Req() request: AuthenticatedRequest,
    @Param('id') bookingId: string,
  ) {
    return this.bookingsService.homeGuests(request.user._id, bookingId);
  }

  @Get('parties/:partyId/guests')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary: "Host's guest list for a party, with who has checked in",
  })
  partyGuests(
    @Req() request: AuthenticatedRequest,
    @Param('partyId') partyId: string,
  ) {
    return this.bookingsService.partyGuests(request.user._id, partyId);
  }

  @Get('properties/:propertyId/taken')
  @ApiOperation({ summary: 'Upcoming booked times for a property' })
  takenTimes(@Param('propertyId') propertyId: string) {
    return this.bookingsService.takenTimes(propertyId);
  }

  @Patch('parties/:id/status')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary: 'Host accepts or declines a request, or either side cancels',
  })
  updatePartyBookingStatus(
    @Req() request: AuthenticatedRequest,
    @Param('id') bookingId: string,
    @Body() { status }: UpdateBookingStatusDto,
  ) {
    return this.bookingsService.updatePartyBookingStatus(
      request.user._id,
      bookingId,
      status,
    );
  }

  @Patch('properties/:id/status')
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary: 'Host accepts or declines a request, or either side cancels',
  })
  updatePropertyBookingStatus(
    @Req() request: AuthenticatedRequest,
    @Param('id') bookingId: string,
    @Body() { status }: UpdateBookingStatusDto,
  ) {
    return this.bookingsService.updatePropertyBookingStatus(
      request.user._id,
      bookingId,
      status,
    );
  }
}
